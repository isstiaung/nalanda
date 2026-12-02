// The trash (ARCH.md §16 #74): a deleted item leaves everything as a delete always did, and one row keeps what it
// was — built by SQLite in the delete's own batch — for 30 days. Restoring runs the snapshot back through the
// import's insert, under a new id, with everything that hung off it.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { getTableColumns } from 'drizzle-orm';
import * as s from '../src/db/schema';
import {
  addPastRead,
  addProgress,
  bulkDelete,
  createLibrary,
  createShare,
  deleteItem,
  deleteUser,
  getItem,
  getTrash,
  listMembersWithKeys,
  listTrash,
  logPlay,
  memberKeys,
  purgeTrash,
  restoreFromTrash,
  setItemTags,
  setWant,
  startRead,
  trashItems,
  updateItemWithTags,
  updateSeries,
  type TrashPayload,
  createItem,
  mergeImportItems,
} from '../src/db/queries';
import { itemStamp } from '../src/federation/items';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import { as, book, html, member, rows, type Member } from './member-helpers';

async function furnished() {
  const asha = await member('asha', 'admin');
  const ravi = await member('ravi');
  const shelf = await createLibrary(env.DB, 'Fiction');
  await env.COVERS.put('cover-piranesi', 'jpegbytes', { httpMetadata: { contentType: 'image/jpeg' } });
  const b = await book(asha, {
    libraryId: shelf.id,
    title: 'Piranesi',
    creators: 'Susanna Clarke',
    isbn13: '9781526622426',
    publisher: 'Bloomsbury',
    published: '2020',
    description: 'A house with infinite halls.',
    length: 245,
    notes: 'A gift from Priya',
    location: 'Study, 2nd shelf',
    copies: 2,
    coverKey: 'cover-piranesi',
    details: JSON.stringify({ openlibrary_id: 'OL123W' }),
    purchasePrice: 49900,
    purchaseCurrency: 'INR',
  });
  // tags and the series as asha, with her review; ravi's rating through the same form as him
  await updateItemWithTags(env.DB, b.id, {}, ['fantasy', 'favourites'], undefined, asha.id, { rating: 9, review: 'Luminous.' }, { name: 'Standalones', number: 2.5, total: 5 });
  await updateItemWithTags(env.DB, b.id, {}, ['fantasy', 'favourites'], undefined, ravi.id, { rating: 7, review: null });
  await addPastRead(env.DB, b.id, { status: 'completed', beganOn: '2024-01-01', endedOn: '2024-01-20' }, asha.id);
  await startRead(env.DB, b.id, '2026-09-01', ravi.id);
  await addProgress(env.DB, b.id, 120, ravi.id);
  await addProgress(env.DB, b.id, 180, ravi.id);
  await env.DB.prepare("INSERT INTO loans (item_id, borrower, loaned_on, due_on, contact, note) VALUES (?1, 'Priya', '2026-03-01', '2026-04-01', 'priya@example.com', 'Birthday')").bind(b.id).run();
  await setWant(env.DB, b.id, ravi.id, true);
  await as(asha, `/items/${b.id}/links`, { body: { label: 'Bookshop', url: 'https://bookshop.example/piranesi' } });
  return { asha, ravi, shelf, b };
}

const payloadOf = async (trashId: number) => JSON.parse((await getTrash(env.DB, trashId))!.payload) as TrashPayload;
const deleter = (m: Member) => ({ id: m.id, sessionKey: m.sessionKey });
const members = async () => memberKeys(await listMembersWithKeys(env.DB));
const restored = async (trashId: number) => {
  const outcome = await restoreFromTrash(env.DB, trashId, await members());
  if ('refused' in outcome) throw new Error(`refused: ${outcome.refused}`);
  return outcome.id;
};

describe('deleting an item', () => {
  it('removes it from every surface as before, keeps its cover, and leaves one trash row holding what it was', async () => {
    const { asha, ravi, shelf, b } = await furnished();
    const token = newShareToken();
    await createShare(env.DB, { token, name: 'Shelf', libraryId: shelf.id });
    clearSharePageCache();

    const res = await as(asha, `/items/${b.id}/delete`, { body: {} });
    expect(res.status).toBe(302);
    expect(await getItem(env.DB, b.id)).toBeNull();
    expect(await rows('SELECT 1 FROM reads WHERE item_id = ?1', b.id)).toEqual([]);
    expect(await rows('SELECT 1 FROM reading_progress WHERE item_id = ?1', b.id)).toEqual([]);
    expect(await html(asha, `/libraries/${shelf.id}`)).not.toContain('Piranesi');
    expect(await html(asha, '/search?q=piranesi')).not.toContain('Piranesi');
    expect((await as(null, `/share/${token}/items/${b.id}`)).status).toBe(404);
    expect(await env.COVERS.get('cover-piranesi')).not.toBeNull(); // kept until the row is purged

    const list = await listTrash(env.DB);
    expect(list).toEqual([
      {
        id: expect.any(Number),
        itemId: b.id,
        libraryId: shelf.id,
        libraryName: 'Fiction',
        mediaType: 'book',
        title: 'Piranesi',
        creators: 'Susanna Clarke',
        coverKey: 'cover-piranesi',
        deletedAt: expect.any(String),
        deletedBy: asha.id,
        deletedByKey: asha.sessionKey,
      },
    ]);
    const p = await payloadOf(list[0]!.id);
    // the item's every column but its id, as the schema names them — a column added later must be here the day it exists
    expect(Object.keys(p.item).sort()).toEqual(Object.keys(getTableColumns(s.items)).filter((k) => k !== 'id').sort());
    expect(p.item).toMatchObject({ title: 'Piranesi', notes: 'A gift from Priya', location: 'Study, 2nd shelf', copies: 2, purchasePrice: 49900, seriesNumber: 2.5, coverKey: 'cover-piranesi' });
    expect(p.tags).toEqual(['fantasy', 'favourites']);
    expect(p.series).toEqual({ name: 'Standalones', number: 2.5, total: 5 });
    expect(p.reads).toEqual([
      { status: 'completed', beganOn: '2024-01-01', endedOn: '2024-01-20', readerId: asha.id },
      { status: 'in_progress', beganOn: '2026-09-01', endedOn: null, readerId: ravi.id },
    ]);
    expect(p.reviews.map((r) => ({ userId: r.userId, rating: r.rating, review: r.review }))).toEqual([
      { userId: asha.id, rating: 9, review: 'Luminous.' },
      { userId: ravi.id, rating: 7, review: null },
    ]);
    expect(p.reviews[0]!.reviewedAt).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    expect(p.loans).toEqual([{ borrower: 'Priya', loanedOn: '2026-03-01', dueOn: '2026-04-01', returnedOn: null, contact: 'priya@example.com', note: 'Birthday', edition: null }]);
    expect(p.plays).toEqual([]);
    expect(p.wants).toEqual([{ userId: ravi.id, at: expect.any(String) }]);
    expect(p.links).toEqual([{ label: 'Bookshop', url: 'https://bookshop.example/piranesi' }]);
    expect(p.people).toEqual({ [asha.id]: asha.sessionKey, [ravi.id]: ravi.sessionKey }); // who each id was, then
    expect(p.progress).toEqual([
      { page: 120, at: expect.any(String), addedBy: ravi.id, read: { status: 'in_progress', beganOn: '2026-09-01', endedOn: null, readerId: ravi.id } },
      { page: 180, at: expect.any(String), addedBy: ravi.id, read: { status: 'in_progress', beganOn: '2026-09-01', endedOn: null, readerId: ravi.id } },
    ]);
  });

  it('in bulk, likewise, by an admin, with the series pruned as before', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const one = await book(asha, { libraryId: shelf.id, title: 'One', coverKey: 'c1' });
    const two = await book(asha, { libraryId: shelf.id, title: 'Two' });
    await updateItemWithTags(env.DB, one.id, {}, [], undefined, asha.id, undefined, { name: 'Lonely', number: 1 });
    const result = await bulkDelete(env.DB, [one.id, two.id, 999_999], deleter(asha));
    expect(result).toEqual({ found: 2, changed: 2, same: 0, skipped: 0, covers: [] });
    expect((await listTrash(env.DB)).map((r) => r.title)).toEqual(['Two', 'One']);
    expect(await rows("SELECT 1 FROM series WHERE name = 'Lonely'")).toEqual([]);
  });

  it('trashes nothing that is not there, and leaves no row for it', async () => {
    expect(await trashItems(env.DB, [42], null)).toEqual({ trashed: 0, expired: [] });
    expect(await listTrash(env.DB)).toEqual([]);
  });

  it('a whole shelf, likewise, by an admin only: its items wait in the trash, restorable onto a shelf of that name', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Everything');
    await env.COVERS.put('cover-one', 'x');
    const one = await book(asha, { libraryId: shelf.id, title: 'One', coverKey: 'cover-one', notes: 'private' });
    const two = await book(asha, { libraryId: shelf.id, title: 'Two' });
    await setItemTags(env.DB, one.id, ['keep']);
    // a member sees no Delete shelf form, and a hand-rolled POST is refused with the reason — nothing moves
    expect(await html(ravi, `/libraries/${shelf.id}`)).not.toContain(`action="/libraries/${shelf.id}/delete"`);
    const refused = await as(ravi, `/libraries/${shelf.id}/delete`, { body: {} });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('Only an admin can delete a shelf');
    expect(await rows('SELECT id FROM items WHERE library_id = ?1 ORDER BY id', shelf.id)).toEqual([{ id: one.id }, { id: two.id }]);
    expect(await listTrash(env.DB)).toEqual([]);
    // an admin: the shelf goes, its items to the trash in the same batch, each naming the shelf and who deleted it
    const page = await html(asha, `/libraries/${shelf.id}`);
    expect(page).toContain(`action="/libraries/${shelf.id}/delete"`);
    expect(page).toContain('can restore the items from the trash');
    expect((await as(asha, `/libraries/${shelf.id}/delete`, { body: {} })).status).toBe(302);
    expect(await rows('SELECT id FROM libraries WHERE id = ?1', shelf.id)).toEqual([]);
    expect(await rows('SELECT id FROM items')).toEqual([]);
    const trashed = await listTrash(env.DB);
    expect(trashed.map((r) => [r.title, r.libraryName, r.deletedBy])).toEqual([
      ['Two', 'Everything', asha.id],
      ['One', 'Everything', asha.id],
    ]);
    expect(await env.COVERS.get('cover-one')).not.toBeNull(); // kept for a restore, as a single delete keeps it
    // the shelf itself is not restorable; a shelf made again under its name takes the items back, with what they had
    expect(await restoreFromTrash(env.DB, trashed[1]!.id, await members())).toEqual({ refused: 'no-shelf', shelf: 'Everything' });
    const again = await createLibrary(env.DB, 'Everything');
    const back = await restored(trashed[1]!.id);
    expect((await getItem(env.DB, back))!).toMatchObject({ libraryId: again.id, title: 'One', coverKey: 'cover-one', notes: 'private' });
    expect(await rows('SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ?1', back)).toEqual([{ name: 'keep' }]);
  });
});

describe('restoring', () => {
  it('brings the item back under a new id with everything it had, and the trash row goes', async () => {
    const { asha, ravi, shelf, b } = await furnished();
    await deleteItem(env.DB, b.id, deleter(asha));
    const [row] = await listTrash(env.DB);
    const newId = await restored(row!.id); // a new id — which may happen to be the old one again, as SQLite hands out max(id)+1
    expect(await listTrash(env.DB)).toEqual([]);

    const item = (await getItem(env.DB, newId))!;
    expect(item).toMatchObject({
      libraryId: shelf.id,
      title: 'Piranesi',
      creators: 'Susanna Clarke',
      isbn13: '9781526622426',
      notes: 'A gift from Priya',
      location: 'Study, 2nd shelf',
      copies: 2,
      coverKey: 'cover-piranesi',
      purchasePrice: 49900,
      purchaseCurrency: 'INR',
      seriesNumber: 2.5,
      addedBy: asha.id,
      status: 'completed',
      rereading: true, // asha finished it, ravi is reading it again
      readCount: 1,
      rating: 8, // the household average of 9 and 7
      review: 'Luminous.',
    });
    expect(item.addedAt).toBe(b.addedAt);
    expect((await rows<{ name: string }>('SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ?1 ORDER BY t.name', newId)).map((r) => r.name)).toEqual(['fantasy', 'favourites']);
    expect(await rows('SELECT s.name, s.total FROM series s WHERE s.id = ?1', item.seriesId)).toEqual([{ name: 'Standalones', total: 5 }]);
    expect(await rows('SELECT status, began_on AS beganOn, ended_on AS endedOn, reader_id AS readerId FROM reads WHERE item_id = ?1 ORDER BY id', newId)).toEqual([
      { status: 'completed', beganOn: '2024-01-01', endedOn: '2024-01-20', readerId: asha.id },
      { status: 'in_progress', beganOn: '2026-09-01', endedOn: null, readerId: ravi.id },
    ]);
    expect(await rows('SELECT user_id AS userId, rating, review FROM reviews WHERE item_id = ?1 ORDER BY id', newId)).toEqual([
      { userId: asha.id, rating: 9, review: 'Luminous.' },
      { userId: ravi.id, rating: 7, review: null },
    ]);
    // the pages, each back on ravi's open read
    const pages = await rows<{ page: number; addedBy: number; reader: number; status: string }>(
      'SELECT p.page, p.added_by AS addedBy, r.reader_id AS reader, r.status FROM reading_progress p JOIN reads r ON r.id = p.read_id WHERE p.item_id = ?1 ORDER BY p.id',
      newId,
    );
    expect(pages).toEqual([
      { page: 120, addedBy: ravi.id, reader: ravi.id, status: 'in_progress' },
      { page: 180, addedBy: ravi.id, reader: ravi.id, status: 'in_progress' },
    ]);
    expect(item.progressPage).toBe(180);
    expect(await rows('SELECT borrower, loaned_on AS loanedOn, due_on AS dueOn, returned_on AS returnedOn, contact, note FROM loans WHERE item_id = ?1', newId)).toEqual([
      { borrower: 'Priya', loanedOn: '2026-03-01', dueOn: '2026-04-01', returnedOn: null, contact: 'priya@example.com', note: 'Birthday' },
    ]);
    expect(await rows('SELECT user_id AS userId FROM wants WHERE item_id = ?1', newId)).toEqual([{ userId: ravi.id }]);
    expect(await rows('SELECT label, url FROM purchase_links WHERE item_id = ?1', newId)).toEqual([{ label: 'Bookshop', url: 'https://bookshop.example/piranesi' }]);
    // back on its shelf, with its cover, and in search
    expect(await html(asha, `/libraries/${shelf.id}`)).toContain('Piranesi');
    expect(await html(asha, `/items/${newId}`)).toContain('src="/covers/cover-piranesi"');
    expect(await html(asha, '/search?q=piranesi')).toContain('Piranesi');
    // and a second restore of the same row is nothing
    expect(await restoreFromTrash(env.DB, row!.id, await members())).toEqual({ refused: 'gone' });
  });

  it('brings the newest book back under its own id with the stamp connections hold — re-dated by an import or not (§16 #90)', async () => {
    const asha = await member('u-asha-login', 'admin');
    const shelf = await createLibrary(env.DB, 'Stamps');
    const b = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'Piranesi', creators: 'Susanna Clarke', isbn13: '9781635575637', details: '{}' });
    const stamp = await itemStamp((await getItem(env.DB, b.id))!);
    const newestTrash = async () => (await rows<{ id: number }>('SELECT id FROM trash ORDER BY id DESC'))[0]!.id;

    await deleteItem(env.DB, b.id, deleter(asha));
    expect(await restored(await newestTrash())).toBe(b.id); // the newest id, handed out again
    expect(await itemStamp((await getItem(env.DB, b.id))!)).toBe(stamp); // and the same book to a connection

    // re-dated by an import since: the time it was first made here comes back with it
    const row = { item: { libraryId: shelf.id, mediaType: 'book' as const, title: 'Piranesi', creators: 'Susanna Clarke', isbn13: '9781635575637', status: 'not_started' as const, copies: 0, details: '{}', addedAt: '2019-03-12 00:00:00' }, tags: [] };
    expect(await mergeImportItems(env.DB, [row], false, undefined, true)).toMatchObject({ merged: 1, dated: 1 });
    expect(await itemStamp((await getItem(env.DB, b.id))!)).toBe(stamp);
    await deleteItem(env.DB, b.id, deleter(asha));
    expect(await restored(await newestTrash())).toBe(b.id);
    const back = (await getItem(env.DB, b.id))!;
    expect(back.addedAt).toBe('2019-03-12 00:00:00');
    expect(await itemStamp(back)).toBe(stamp);
  });

  it('brings a game back with its plays, and a record with its grades', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Things');
    const { createItem } = await import('../src/db/queries');
    const game = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'boardgame', title: 'Azul', details: JSON.stringify({ bgg_id: 230802 }) });
    await logPlay(env.DB, game.id, '2026-05-05', asha.id);
    await env.DB.prepare("INSERT INTO plays (item_id, played_on, logged_by) VALUES (?1, '2026-06-06', NULL)").bind(game.id).run(); // a member removed since
    const record = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'vinyl', title: 'Kind of Blue', details: '{}', mediaCondition: 'VG+', sleeveCondition: 'VG' });
    await bulkDelete(env.DB, [game.id, record.id], deleter(asha));
    for (const row of await listTrash(env.DB)) await restored(row.id);
    const [g] = await rows<{ id: number }>("SELECT id FROM items WHERE title = 'Azul'");
    expect(await rows('SELECT played_on AS playedOn, logged_by AS loggedBy FROM plays WHERE item_id = ?1 ORDER BY id', g!.id)).toEqual([
      { playedOn: '2026-05-05', loggedBy: asha.id },
      { playedOn: '2026-06-06', loggedBy: null },
    ]);
    expect(await rows("SELECT media_condition AS media, sleeve_condition AS sleeve, details FROM items WHERE title = 'Kind of Blue'")).toEqual([{ media: 'VG+', sleeve: 'VG', details: '{}' }]);
    expect(await rows("SELECT details FROM items WHERE title = 'Azul'")).toEqual([{ details: JSON.stringify({ bgg_id: 230802 }) }]);
  });

  it('makes a member removed since nobody on what was theirs, and drops their want', async () => {
    const { asha, ravi, b } = await furnished();
    await deleteItem(env.DB, b.id, deleter(asha));
    await deleteUser(env.DB, ravi.id);
    const [row] = await listTrash(env.DB);
    const newId = await restored(row!.id);
    expect(await rows('SELECT reader_id AS readerId FROM reads WHERE item_id = ?1 ORDER BY id', newId)).toEqual([{ readerId: asha.id }, { readerId: null }]);
    expect(await rows('SELECT user_id AS userId FROM reviews WHERE item_id = ?1 ORDER BY id', newId)).toEqual([{ userId: asha.id }, { userId: null }]);
    expect(await rows('SELECT added_by AS addedBy FROM reading_progress WHERE item_id = ?1', newId)).toEqual([{ addedBy: null }, { addedBy: null }]);
    expect(await rows('SELECT 1 FROM wants WHERE item_id = ?1', newId)).toEqual([]);
  });

  it('gives a member given a removed member’s id since nothing of theirs — reads, review, pages, want (§16 #56)', async () => {
    const { asha, ravi, b } = await furnished();
    await deleteItem(env.DB, b.id, deleter(ravi)); // ravi deleted it, too
    await deleteUser(env.DB, ravi.id);
    const newcomer = await member('newcomer'); // ids are reused: the newest member's id is free again
    expect(newcomer.id).toBe(ravi.id);
    expect(newcomer.sessionKey).not.toBe(ravi.sessionKey);
    // the page names nobody as the deleter
    const text = await html(asha, '/trash');
    expect(text).toContain('Piranesi');
    expect(text).not.toContain('by newcomer');
    expect(text).not.toContain('by ravi');
    const [row] = await listTrash(env.DB);
    const newId = await restored(row!.id);
    expect(await rows('SELECT reader_id AS readerId FROM reads WHERE item_id = ?1 ORDER BY id', newId)).toEqual([{ readerId: asha.id }, { readerId: null }]);
    expect(await rows('SELECT user_id AS userId FROM reviews WHERE item_id = ?1 ORDER BY id', newId)).toEqual([{ userId: asha.id }, { userId: null }]);
    expect(await rows('SELECT added_by AS addedBy FROM reading_progress WHERE item_id = ?1', newId)).toEqual([{ addedBy: null }, { addedBy: null }]);
    expect(await rows('SELECT 1 FROM wants WHERE item_id = ?1', newId)).toEqual([]);
    // on the page, the old member's read and rating are a former member's, and the newcomer has none
    const page = await html(newcomer, `/items/${newId}`);
    expect(page).toContain('Former member');
    expect(page).not.toContain('<span class="reviewer">newcomer</span>');
    expect(page).toMatch(/newcomer<\/span><\/p><p class="reading-summary muted">Not started\./);
  });

  it('happens once: two restores of one row at once make one item, the second refused whole', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const b = await book(asha, { libraryId: shelf.id, title: 'Once only' });
    await addPastRead(env.DB, b.id, { status: 'completed', beganOn: '2024-01-01', endedOn: '2024-01-20' }, asha.id);
    await setItemTags(env.DB, b.id, ['keep']);
    await deleteItem(env.DB, b.id, deleter(asha));
    const [row] = await listTrash(env.DB);
    const keys = await members();
    const outcomes = await Promise.all([restoreFromTrash(env.DB, row!.id, keys), restoreFromTrash(env.DB, row!.id, keys)]);
    expect(outcomes.filter((o) => 'id' in o)).toHaveLength(1);
    expect(outcomes.filter((o) => 'refused' in o)).toEqual([{ refused: 'gone' }]);
    expect(await rows("SELECT id FROM items WHERE title = 'Once only'")).toHaveLength(1);
    expect(await rows("SELECT r.id FROM reads r JOIN items i ON i.id = r.item_id WHERE i.title = 'Once only'")).toHaveLength(1);
    expect(await rows('SELECT it.item_id FROM item_tags it')).toHaveLength(1);
    expect(await listTrash(env.DB)).toEqual([]);
    // and through the page, a Restore clicked twice: one restores, the other finds nothing
    const twice = await book(asha, { libraryId: shelf.id, title: 'Twice' });
    await deleteItem(env.DB, twice.id, deleter(asha));
    const [row2] = await listTrash(env.DB);
    const [r1, r2] = await Promise.all([as(asha, `/trash/${row2!.id}/restore`, { body: {} }), as(asha, `/trash/${row2!.id}/restore`, { body: {} })]);
    expect([r1.status, r2.status].sort()).toEqual([302, 404]);
    expect(await rows("SELECT id FROM items WHERE title = 'Twice'")).toHaveLength(1);
  });

  it('is one batch, its tags inside: a failure linking them leaves the item in the trash, never back without them', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const b = await book(asha, { libraryId: shelf.id, title: 'Tagged' });
    await setItemTags(env.DB, b.id, ['keep']);
    await deleteItem(env.DB, b.id, deleter(asha));
    const [row] = await listTrash(env.DB);
    await env.DB.prepare("CREATE TRIGGER fail_tags BEFORE INSERT ON item_tags BEGIN SELECT RAISE(ABORT, 'no tags today'); END").run();
    await expect(restoreFromTrash(env.DB, row!.id, await members())).rejects.toThrow();
    expect(await rows('SELECT id FROM items')).toEqual([]);
    expect((await listTrash(env.DB)).map((r) => r.title)).toEqual(['Tagged']); // still there, to try again
    await env.DB.prepare('DROP TRIGGER fail_tags').run();
    const id = await restored(row!.id);
    expect(await rows('SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ?1', id)).toEqual([{ name: 'keep' }]);
  });

  it('keeps the stamp connections hold only under its own id: under another book’s old id it is a new book to them (§16 #90)', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const middlemarch = await book(asha, { libraryId: shelf.id, title: 'Middlemarch' });
    const piranesi = await book(asha, { libraryId: shelf.id, title: 'Piranesi' });
    // two books from one import batch share their second
    await env.DB.prepare("UPDATE items SET added_at = '2026-09-01 10:00:00', created_at = NULL").run();
    const was = { middlemarch: await itemStamp((await getItem(env.DB, middlemarch.id))!), piranesi: await itemStamp((await getItem(env.DB, piranesi.id))!) };
    await deleteItem(env.DB, middlemarch.id, deleter(asha));
    await deleteItem(env.DB, piranesi.id, deleter(asha));
    const trashed = await listTrash(env.DB);
    const rowOf = (title: string) => trashed.find((r) => r.title === title)!.id;
    // Piranesi restored first comes back under Middlemarch's old id, and must not carry Middlemarch's stamp
    const p = await restored(rowOf('Piranesi'));
    expect(p).toBe(middlemarch.id);
    const stamp = await itemStamp((await getItem(env.DB, p))!);
    expect(stamp).not.toBe(was.middlemarch);
    expect(stamp).not.toBe(was.piranesi);
    // Middlemarch then lands under Piranesi's old id: likewise a new book to a connection, its date added still its own
    const m = await restored(rowOf('Middlemarch'));
    expect(m).toBe(piranesi.id);
    expect(await itemStamp((await getItem(env.DB, m))!)).not.toBe(was.piranesi);
    expect((await getItem(env.DB, m))!.addedAt).toBe('2026-09-01 10:00:00');
  });

  it('leaves a series’ total as it is now — corrected since the snapshot — and fills one in only where there is none (§16 #52)', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const one = await book(asha, { libraryId: shelf.id, title: 'Leviathan Wakes' });
    const two = await book(asha, { libraryId: shelf.id, title: 'Caliban’s War' });
    await updateItemWithTags(env.DB, one.id, {}, [], undefined, asha.id, undefined, { name: 'The Expanse', number: 1, total: 4 });
    await updateItemWithTags(env.DB, two.id, {}, [], undefined, asha.id, undefined, { name: 'The Expanse', number: 2, total: null });
    await deleteItem(env.DB, two.id, deleter(asha)); // the snapshot says 4
    const sid = (await rows<{ id: number }>("SELECT id FROM series WHERE name = 'The Expanse'"))[0]!.id;
    await updateSeries(env.DB, sid, 'The Expanse', 9); // corrected since
    const [row] = await listTrash(env.DB);
    const back = await restored(row!.id);
    expect((await getItem(env.DB, back))!.seriesId).toBe(sid);
    expect(await rows('SELECT total FROM series WHERE id = ?1', sid)).toEqual([{ total: 9 }]);
    // a total cleared since takes the snapshot's, which is better than none
    await deleteItem(env.DB, back, deleter(asha)); // the snapshot says 9
    await updateSeries(env.DB, sid, 'The Expanse', null);
    const [row2] = await listTrash(env.DB);
    await restored(row2!.id);
    expect(await rows('SELECT total FROM series WHERE id = ?1', sid)).toEqual([{ total: 9 }]);
  });

  it('reports the id the insert was given, not whatever is newest once it is done', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const b = await book(asha, { libraryId: shelf.id, title: 'Mine' });
    await deleteItem(env.DB, b.id, deleter(asha));
    const [row] = await listTrash(env.DB);
    // another item added the moment it is restored — by a trigger, so it lands inside the restore's own batch
    await env.DB.prepare(
      `CREATE TRIGGER decoy AFTER INSERT ON items WHEN NEW.title <> 'Decoy' BEGIN
         INSERT INTO items (library_id, media_type, title, details) VALUES (NEW.library_id, 'book', 'Decoy', '{}');
       END`,
    ).run();
    const id = await restored(row!.id);
    await env.DB.prepare('DROP TRIGGER decoy').run();
    expect((await getItem(env.DB, id))!.title).toBe('Mine');
    expect((await rows<{ id: number }>("SELECT id FROM items WHERE title = 'Decoy'"))[0]!.id).toBeGreaterThan(id);
  });

  it('goes to the shelf it was on while that shelf is still so named, else to a shelf of that name, else is refused and stays', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Doomed shelf');
    const b = await book(asha, { libraryId: shelf.id, title: 'Orphan' });
    await deleteItem(env.DB, b.id, deleter(asha));
    // the shelf gone, and its id given to another shelf: not that one
    await env.DB.prepare('DELETE FROM libraries WHERE id = ?1').bind(shelf.id).run();
    const other = await createLibrary(env.DB, 'Someone else’s shelf');
    expect(other.id).toBe(shelf.id);
    const [row] = await listTrash(env.DB);
    expect(await restoreFromTrash(env.DB, row!.id, await members())).toEqual({ refused: 'no-shelf', shelf: 'Doomed shelf' });
    expect(await listTrash(env.DB)).toHaveLength(1); // still there, to restore once the shelf is back, or to let go
    const res = await as(asha, `/trash/${row!.id}/restore`, { body: {} });
    expect(res.headers.get('location')).toBe(`/trash?noshelf=${row!.id}`);
    expect(await html(asha, `/trash?noshelf=${row!.id}`)).toContain('its shelf “Doomed shelf” is no longer here');
    // a shelf of that name again, under any id: there
    const again = await createLibrary(env.DB, 'doomed shelf');
    const newId = await restored(row!.id);
    expect((await getItem(env.DB, newId))!.libraryId).toBe(again.id);
    // a shelf merely renamed keeps its items' restores: same id, the name the snapshot has is checked only when it differs
    const shelf2 = await createLibrary(env.DB, 'Before');
    const c2 = await book(asha, { libraryId: shelf2.id, title: 'Renamed shelf item' });
    await deleteItem(env.DB, c2.id, deleter(asha));
    await env.DB.prepare("UPDATE libraries SET name = 'After' WHERE id = ?1").bind(shelf2.id).run();
    const [row2] = await listTrash(env.DB);
    expect(await restoreFromTrash(env.DB, row2!.id, await members())).toEqual({ refused: 'no-shelf', shelf: 'Before' });
  });

  it('purges what is past its time on every delete, so the 30 days hold without anyone opening the page', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    await env.COVERS.put('old-cover', 'x');
    const old = await book(asha, { libraryId: shelf.id, title: 'Old', coverKey: 'old-cover' });
    await deleteItem(env.DB, old.id, deleter(asha));
    await env.DB.prepare("UPDATE trash SET deleted_at = datetime('now', '-31 days')").run();
    const next = await book(asha, { libraryId: shelf.id, title: 'Next' });
    expect(await trashItems(env.DB, [next.id], deleter(asha))).toEqual({ trashed: 1, expired: ['old-cover'] });
    expect((await listTrash(env.DB)).map((r) => r.title)).toEqual(['Next']);
    // through the item page's delete, the purged row's cover object goes too
    await env.COVERS.put('old-cover-2', 'x');
    const aging = await book(asha, { libraryId: shelf.id, title: 'Aging', coverKey: 'old-cover-2' });
    await deleteItem(env.DB, aging.id, deleter(asha));
    await env.DB.prepare("UPDATE trash SET deleted_at = datetime('now', '-31 days')").run();
    const last = await book(asha, { libraryId: shelf.id, title: 'Last' });
    await as(asha, `/items/${last.id}/delete`, { body: {} });
    expect((await listTrash(env.DB)).map((r) => r.title)).toEqual(['Last']);
    expect(await env.COVERS.get('old-cover-2')).toBeNull();
  });
});

describe('the 30 days', () => {
  it('hold on every item write: a snapshot past its days is let go of, and never restored', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    await env.COVERS.put('old-secret', 'x');
    const b = await book(asha, { libraryId: shelf.id, title: 'Old secret', notes: 'private note', location: 'Safe', coverKey: 'old-secret' });
    const other = await book(asha, { libraryId: shelf.id, title: 'Other' });
    await env.DB.prepare("INSERT INTO loans (item_id, borrower, loaned_on) VALUES (?1, 'Priya', '2026-03-01')").bind(b.id).run();
    await deleteItem(env.DB, b.id, deleter(asha));
    await env.DB.prepare("UPDATE trash SET deleted_at = datetime('now', '-45 days')").run();
    const row = (await rows<{ id: number }>('SELECT id FROM trash'))[0];
    expect(await listTrash(env.DB)).toEqual([]); // past its days it is no longer listed: it can't be restored
    expect((await getTrash(env.DB, row!.id))!.payload).toContain('private note');
    // a restore is refused whatever the row still holds
    expect(await restoreFromTrash(env.DB, row!.id, await members())).toEqual({ refused: 'expired' });
    expect(await rows("SELECT id FROM items WHERE title = 'Old secret'")).toEqual([]);
    // an ordinary edit of any item lets the snapshot go: the notes, the location, the borrower
    await updateItemWithTags(env.DB, other.id, { title: 'Other 2' }, [], undefined, asha.id, undefined, undefined, undefined, deleter(asha));
    const stub = (await getTrash(env.DB, row!.id))!;
    expect(stub.payload).toBe('{}');
    expect(stub.coverKey).toBe('old-secret'); // the line waits, with its cover's key, for the purge that deletes the object
    expect(await env.COVERS.get('old-secret')).not.toBeNull();
    expect(await restoreFromTrash(env.DB, row!.id, await members())).toEqual({ refused: 'expired' });
    // opening the page takes nothing — a GET writes nothing (§16 #120) — and doesn't show the line
    expect(await html(asha, '/trash')).not.toContain('Old secret');
    expect(await getTrash(env.DB, row!.id)).not.toBeNull();
    expect(await env.COVERS.get('old-secret')).not.toBeNull();
    // Restore pressed on it all the same — a tab left open since it was listed — is refused through the page, and
    // that POST's sweep takes the line and the object
    expect((await as(asha, `/trash/${row!.id}/restore`, { body: {} })).headers.get('location')).toBe('/trash?expired=1');
    expect(await getTrash(env.DB, row!.id)).toBeNull();
    expect(await env.COVERS.get('old-secret')).toBeNull();
    expect(await html(asha, '/trash?expired=1')).toContain('past its 30 days');
  });
});

describe('the Trash page', () => {
  it('is an admin’s: lists what was deleted, restores, deletes for good, and purges what is past its time', async () => {
    const { asha, ravi, b } = await furnished();
    await as(ravi, `/items/${b.id}/delete`, { body: {} }); // any member may delete one item from its page
    expect((await as(ravi, '/trash')).status).toBe(403);
    expect((await as(ravi, '/trash/1/restore', { body: {} })).status).toBe(403);

    const text = await html(asha, '/trash');
    expect(text).toContain('<h1>Trash</h1>');
    expect(text).toContain('Piranesi');
    expect(text).toContain('by ravi');
    expect(text).toContain('action="/trash/');
    expect(await html(asha, '/')).toContain('href="/trash"');
    expect(await html(ravi, '/')).not.toContain('href="/trash"');

    const [row] = await listTrash(env.DB);
    const res = await as(asha, `/trash/${row!.id}/restore`, { body: {} });
    expect(res.status).toBe(302);
    const newId = Number(res.headers.get('location')!.match(/restored=(\d+)/)![1]);
    expect(await html(asha, `/trash?restored=${newId}`)).toContain(`href="/items/${newId}"`);
    expect(await html(asha, '/trash')).toContain('Nothing in the trash.');

    // delete for good: the row and the cover go
    await as(asha, `/items/${newId}/delete`, { body: {} });
    const [again] = await listTrash(env.DB);
    expect(await env.COVERS.get('cover-piranesi')).not.toBeNull();
    expect((await as(asha, `/trash/${again!.id}/discard`, { body: {} })).status).toBe(302);
    expect(await listTrash(env.DB)).toEqual([]);
    expect(await env.COVERS.get('cover-piranesi')).toBeNull();
  });

  it('never purges on a GET: a row past its 30 days is not listed, and goes — its cover’s object with it — with the next delete or either button', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    await env.COVERS.put('old-cover', 'x');
    const old = await book(asha, { libraryId: shelf.id, title: 'Old', coverKey: 'old-cover' });
    const fresh = await book(asha, { libraryId: shelf.id, title: 'Fresh' });
    await deleteItem(env.DB, old.id, deleter(asha));
    await deleteItem(env.DB, fresh.id, deleter(asha));
    await env.DB.prepare("UPDATE trash SET deleted_at = datetime('now', '-31 days') WHERE title = 'Old'").run();
    expect(await purgeTrash(env.DB)).toEqual(['old-cover']);
    expect((await listTrash(env.DB)).map((r) => r.title)).toEqual(['Fresh']);

    const expire = async (title: string, coverKey: string) => {
      await env.COVERS.put(coverKey, 'x');
      const doomed = await book(asha, { libraryId: shelf.id, title, coverKey });
      await deleteItem(env.DB, doomed.id, deleter(asha));
      await env.DB.prepare("UPDATE trash SET deleted_at = datetime('now', '-31 days') WHERE title = ?1").bind(title).run();
    };
    const held = async () => (await rows<{ title: string }>('SELECT title FROM trash ORDER BY id')).map((r) => r.title);

    // the page lists what can still be restored, says how many, and takes nothing: the row and its cover stay
    await expire('Older', 'old-cover-2');
    for (let i = 0; i < 2; i++) {
      const text = await html(asha, '/trash');
      expect(text).not.toContain('Older');
      expect(text).toContain('Fresh');
      expect(text).toMatch(/1 ITEM\b/i);
    }
    expect(await held()).toEqual(['Fresh', 'Older']);
    expect(await env.COVERS.get('old-cover-2')).not.toBeNull();

    // "Delete for good" on another row sweeps it in the same batch, and its cover's object goes after the response
    const [row] = await listTrash(env.DB);
    expect((await as(asha, `/trash/${row!.id}/discard`, { body: {} })).status).toBe(302);
    expect(await held()).toEqual([]);
    expect(await env.COVERS.get('old-cover-2')).toBeNull();

    // so does a Restore — here of a row that is already gone, which restores nothing
    await expire('Oldest', 'old-cover-3');
    expect((await as(asha, '/trash/99999/restore', { body: {} })).status).toBe(404);
    expect(await held()).toEqual([]);
    expect(await env.COVERS.get('old-cover-3')).toBeNull();

    // and so does a delete anywhere in the app, in a household that never opens this page
    await expire('Ancient', 'old-cover-4');
    const last = await book(asha, { libraryId: shelf.id, title: 'Last' });
    await as(asha, `/items/${last.id}/delete`, { body: {} });
    expect(await held()).toEqual(['Last']);
    expect(await env.COVERS.get('old-cover-4')).toBeNull();
  });
});
