// Reading progress from Kindle highlights (ARCH.md §16 #125): a matched book's clippings suggest a read started on the
// first clipping's day and the furthest page a clipping names — ticked suggestions the preview shows, written only when
// ticked, in the member's own reads, forwards only, never a finish, and never as connections' news.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { addProgress, createLibrary, startRead } from '../src/db/queries';
import { createConnectionView } from '../src/db/federation';
import { clippingPage, clippingSuggestion, type KindleHighlight } from '../src/lib/quotes';
import app from '../src/index';
import { parseClippings } from '../public/kindle.js';
import { book, member, readsOf, rows, type Member } from './member-helpers';

/** A day `n` days before today (UTC, as todayOf() is with no tz cookie), as 'YYYY-MM-DD'. */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const TODAY = daysAgo(0);
const at = (n: number, time = '21:14:03') => `${daysAgo(n)} ${time}`;
const hl = (page: string | null, when: string | null, text = `Highlight ${Math.random()}`): KindleHighlight => ({ text, page, note: null, at: when });

/** A "My Clippings.txt" for one book, its clippings as Kindle writes them: "- Your Highlight on page 42 | Location … | Added on …". */
function clippings(title: string, author: string, list: Array<{ where: string; daysAgo: number; text: string }>): string {
  const long = (n: number) => new Date(Date.now() - n * 86_400_000).toLocaleString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  return list.map((c) => `${title} (${author})\r\n- Your Highlight ${c.where} | Added on ${long(c.daysAgo)} 21:14:03\r\n\r\n${c.text}\r\n==========\r\n`).join('');
}

async function postKindle(who: Member, body: unknown) {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request('http://nalanda.test/api/import/kindle', {
      method: 'POST',
      headers: { origin: 'http://nalanda.test', cookie: who.cookie, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return JSON.parse(text) as { matched: number; quotes: number; started: number; pages: number; suggestions: Array<Record<string, unknown>> };
}

const progressOf = (itemId: number) =>
  rows<{ page: number; at: string; addedBy: number | null; readId: number | null }>(
    'SELECT page, at, added_by AS addedBy, read_id AS readId FROM reading_progress WHERE item_id = ?1 ORDER BY id',
    itemId,
  );

describe('what a book’s clippings suggest', () => {
  const none = { reads: 0, open: null };

  it('a page is a page: "p. 42", the far end of "p. 41-42" — never a Location, never "p. xii"', () => {
    expect([clippingPage('p. 42'), clippingPage('p. 41-42'), clippingPage('loc. 612-614'), clippingPage('p. xii'), clippingPage(null), clippingPage('p. 0')]).toEqual([42, 42, null, null, null, null]);
  });

  it('the furthest page wins, dated by the first clipping that reached it; the read starts on the first clipping’s day', () => {
    const s = clippingSuggestion([hl('p. 40', at(30)), hl('p. 212', at(12)), hl('p. 212', at(5)), hl('p. 90', at(2)), hl('loc. 9000', at(1))], none, TODAY);
    expect(s).toEqual({ start: daysAgo(30), page: { page: 212, at: at(12), on: daysAgo(12) } });
  });

  it('location-only clippings offer no page — only the read, to someone with none', () => {
    expect(clippingSuggestion([hl('loc. 612-614', at(10)), hl('loc. 1200', at(3))], none, TODAY)).toEqual({ start: daysAgo(10), page: null });
    expect(clippingSuggestion([hl('loc. 612-614', at(10))], { reads: 1, open: { beganOn: daysAgo(40), maxPage: 0, maxAt: null } }, TODAY)).toBeNull();
  });

  it('undated clippings (the app’s notebook) and those dated after today count for nothing', () => {
    expect(clippingSuggestion([hl('p. 42', null)], none, TODAY)).toBeNull();
    expect(clippingSuggestion([hl('p. 42', `${daysAgo(-3)} 10:00:00`)], none, TODAY)).toBeNull();
  });

  it('never moves a reading backwards, nor before it began, and leaves a finished book alone', () => {
    const file = [hl('p. 120', at(10))];
    expect(clippingSuggestion(file, { reads: 1, open: { beganOn: daysAgo(30), maxPage: 80, maxAt: at(25) } }, TODAY)).toEqual({ start: null, page: { page: 120, at: at(10), on: daysAgo(10) } });
    expect(clippingSuggestion(file, { reads: 1, open: { beganOn: daysAgo(30), maxPage: 120, maxAt: at(25) } }, TODAY)).toBeNull();
    expect(clippingSuggestion(file, { reads: 2, open: { beganOn: daysAgo(5), maxPage: 0, maxAt: null } }, TODAY)).toBeNull(); // a re-read begun since
    expect(clippingSuggestion(file, { reads: 1, open: null }, TODAY)).toBeNull(); // finished or stopped
  });

  it('never lands behind a page recorded later: the clipping must be at or after the read’s latest entry', () => {
    const file = [hl('p. 212', at(10))];
    expect(clippingSuggestion(file, { reads: 1, open: { beganOn: daysAgo(30), maxPage: 50, maxAt: at(2) } }, TODAY)).toBeNull();
    expect(clippingSuggestion(file, { reads: 1, open: { beganOn: daysAgo(30), maxPage: 50, maxAt: at(10) } }, TODAY)).toEqual({ start: null, page: { page: 212, at: at(10), on: daysAgo(10) } });
    expect(clippingSuggestion(file, { reads: 1, open: { beganOn: daysAgo(30), maxPage: 50, maxAt: at(12) } }, TODAY)).toEqual({ start: null, page: { page: 212, at: at(10), on: daysAgo(10) } });
  });

  it('reads Kindle’s own file through the browser’s parser', () => {
    const books = parseClippings(clippings('Piranesi', 'Clarke, Susanna', [
      { where: 'on page 18 | Location 250-252', daysAgo: 9, text: 'The beauty of the House is immeasurable.' },
      { where: 'on page 145 | Location 2210-2212', daysAgo: 4, text: 'I am the Beloved Child of the House.' },
      { where: 'at Location 3000-3001', daysAgo: 2, text: 'A location, not a page.' },
    ]));
    expect(clippingSuggestion(books[0]!.highlights, none, TODAY)).toMatchObject({ start: daysAgo(9), page: { page: 145, on: daysAgo(4) } });
  });
});

describe('the Kindle import’s reading suggestions', () => {
  async function setup() {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const here = await book(asha, { libraryId: shelf.id, title: 'Piranesi', creators: 'Susanna Clarke', length: 272 });
    const highlights = [hl('p. 18', at(9)), hl('p. 145', at(4)), hl('loc. 3000', at(2))];
    const post = (who: Member, accept?: { start: boolean; page: boolean }, dryRun = false) =>
      postKindle(who, { libraryId: shelf.id, dryRun, books: [{ title: 'Piranesi', author: 'Susanna Clarke', highlights, ...(accept ? { accept } : {}) }] });
    return { asha, ravi, shelf, here, post };
  }

  it('the preview suggests, and writes nothing', async () => {
    const { asha, here, post } = await setup();
    const preview = await post(asha, undefined, true);
    expect(preview.suggestions).toEqual([{ i: 0, title: 'Piranesi', start: daysAgo(9), page: { page: 145, at: at(4), on: daysAgo(4) } }]);
    expect(await readsOf(here.id)).toEqual([]);
    expect(await rows('SELECT id FROM quotes')).toEqual([]);
  });

  it('ticked, it starts the member’s read on the first clipping’s day and records the page on its own — no finish, no feed entry', async () => {
    const { asha, here, post } = await setup();
    await createConnectionView(env.DB, { name: 'Shared', libraryId: null, mediaType: null, status: null, owned: null });
    const done = await post(asha, { start: true, page: true });
    expect(done).toMatchObject({ quotes: 3, started: 1, pages: 1 });
    expect(await readsOf(here.id)).toEqual([expect.objectContaining({ readerId: asha.id, status: 'in_progress', beganOn: daysAgo(9), endedOn: null })]);
    expect(await progressOf(here.id)).toEqual([expect.objectContaining({ page: 145, at: at(4), addedBy: asha.id })]);
    expect((await rows('SELECT status, progress_page, began_on FROM items WHERE id = ?1', here.id))[0]).toEqual({ status: 'in_progress', progress_page: 145, began_on: daysAgo(9) });
    // never today's news, nor last week's: no entry on either feed, and the marker gone with the batch
    expect(await rows('SELECT kind FROM activity_log')).toEqual([]);
    expect(await rows('SELECT kind FROM member_activity')).toEqual([]);
    expect(await rows('SELECT * FROM import_in_progress')).toEqual([]);
    // a second run: the quotes and the page are there, the read is open — nothing twice
    const again = await post(asha, { start: true, page: true });
    expect(again).toMatchObject({ quotes: 0, started: 0, pages: 0 });
    expect(await progressOf(here.id)).toHaveLength(1);
    expect(await readsOf(here.id)).toHaveLength(1);
  });

  it('unticked writes nothing but the quotes', async () => {
    const { asha, here, post } = await setup();
    const done = await post(asha);
    expect(done).toMatchObject({ quotes: 3, started: 0, pages: 0 });
    expect(await readsOf(here.id)).toEqual([]);
    expect(await progressOf(here.id)).toEqual([]);
    await post(asha, { start: false, page: false });
    expect(await readsOf(here.id)).toEqual([]);
  });

  it('the page alone, with no read: the read opens on the page’s day, as recording a page does', async () => {
    const { asha, here, post } = await setup();
    expect(await post(asha, { start: false, page: true })).toMatchObject({ started: 0, pages: 1 });
    expect(await readsOf(here.id)).toEqual([expect.objectContaining({ readerId: asha.id, status: 'in_progress', beganOn: daysAgo(4) })]);
  });

  it('later progress is never moved backwards, whatever is posted', async () => {
    const { asha, here, post } = await setup();
    await startRead(env.DB, here.id, daysAgo(20), asha.id);
    await addProgress(env.DB, here.id, 200, asha.id, daysAgo(1));
    expect((await post(asha, undefined, true)).suggestions).toEqual([]);
    expect(await post(asha, { start: true, page: true })).toMatchObject({ started: 0, pages: 0 });
    expect((await progressOf(here.id)).map((p) => p.page)).toEqual([200]);
    expect((await rows('SELECT progress_page FROM items WHERE id = ?1', here.id))[0]).toEqual({ progress_page: 200 });
  });

  it('an open read behind the file moves forwards, dated by the clipping, and keeps its start', async () => {
    const { asha, here, post } = await setup();
    await startRead(env.DB, here.id, daysAgo(20), asha.id);
    await addProgress(env.DB, here.id, 60, asha.id, daysAgo(15));
    await env.DB.prepare('UPDATE reading_progress SET at = ?1 WHERE item_id = ?2').bind(at(15, '08:00:00'), here.id).run();
    const preview = await post(asha, undefined, true);
    expect(preview.suggestions).toEqual([{ i: 0, title: 'Piranesi', start: null, page: { page: 145, at: at(4), on: daysAgo(4) } }]);
    expect(await post(asha, { start: true, page: true })).toMatchObject({ started: 0, pages: 1 });
    expect((await progressOf(here.id)).map((p) => [p.page, p.at.slice(0, 10)])).toEqual([[60, expect.any(String)], [145, daysAgo(4)]]);
    expect(await readsOf(here.id)).toEqual([expect.objectContaining({ beganOn: daysAgo(20), status: 'in_progress' })]);
  });

  it('a clipping older than the read’s latest page is not offered, nor written: the page would land behind it', async () => {
    const { asha, here, post } = await setup();
    await startRead(env.DB, here.id, daysAgo(20), asha.id);
    await addProgress(env.DB, here.id, 50, asha.id, daysAgo(2));
    await env.DB.prepare('UPDATE reading_progress SET at = ?1 WHERE item_id = ?2').bind(at(2, '08:00:00'), here.id).run();
    // the file's p. 145 is dated 4 days ago: past the page, but before it was recorded
    expect((await post(asha, undefined, true)).suggestions).toEqual([]);
    expect(await post(asha, { start: true, page: true })).toMatchObject({ started: 0, pages: 0 });
    expect((await progressOf(here.id)).map((p) => p.page)).toEqual([50]);
    expect((await rows('SELECT progress_page FROM items WHERE id = ?1', here.id))[0]).toEqual({ progress_page: 50 });
  });

  it('the statement holds the line too: a book posted twice is checked against the reads as read once, before either', async () => {
    const { asha, shelf, here } = await setup();
    await startRead(env.DB, here.id, daysAgo(20), asha.id);
    const books = [
      { title: 'Piranesi', author: 'Susanna Clarke', highlights: [hl('p. 145', at(4))], accept: { start: false, page: true } },
      { title: 'Piranesi', author: 'Susanna Clarke', highlights: [hl('p. 200', at(6))], accept: { start: false, page: true } },
    ];
    // the second's p. 200 is further, but older than the p. 145 the first just recorded: progressStatements() refuses it
    expect(await postKindle(asha, { libraryId: shelf.id, books })).toMatchObject({ pages: 1 });
    expect((await progressOf(here.id)).map((p) => p.page)).toEqual([145]);
    expect((await rows('SELECT progress_page FROM items WHERE id = ?1', here.id))[0]).toEqual({ progress_page: 145 });
  });

  it('a finished book is left alone', async () => {
    const { asha, here, post } = await setup();
    await env.DB.prepare("INSERT INTO reads (item_id, reader_id, status, began_on, ended_on) VALUES (?1, ?2, 'completed', ?3, ?4)").bind(here.id, asha.id, daysAgo(60), daysAgo(40)).run();
    expect((await post(asha, undefined, true)).suggestions).toEqual([]);
    expect(await post(asha, { start: true, page: true })).toMatchObject({ started: 0, pages: 0 });
    expect(await readsOf(here.id)).toEqual([expect.objectContaining({ status: 'completed', endedOn: daysAgo(40) })]);
    expect(await progressOf(here.id)).toEqual([]);
  });

  it('another member’s read is untouched: the importer’s own reading is what moves', async () => {
    const { asha, ravi, here, post } = await setup();
    await startRead(env.DB, here.id, daysAgo(30), ravi.id);
    await addProgress(env.DB, here.id, 250, ravi.id, daysAgo(1));
    // Ravi is further along, but it is Asha's file: her suggestions are hers
    expect((await post(asha, undefined, true)).suggestions).toEqual([expect.objectContaining({ start: daysAgo(9), page: expect.objectContaining({ page: 145 }) })]);
    await post(asha, { start: true, page: true });
    const reads = await readsOf(here.id);
    expect(reads.find((r) => r.readerId === ravi.id)).toMatchObject({ beganOn: daysAgo(30), status: 'in_progress' });
    expect(reads.find((r) => r.readerId === asha.id)).toMatchObject({ beganOn: daysAgo(9), status: 'in_progress' });
    const pages = await progressOf(here.id);
    expect(pages.filter((p) => p.addedBy === ravi.id).map((p) => p.page)).toEqual([250]);
    expect(pages.filter((p) => p.addedBy === asha.id).map((p) => p.page)).toEqual([145]);
    // and a member importing it never writes into an admin's reads either
    const ravisRun = await post(ravi, { start: true, page: true });
    expect(ravisRun).toMatchObject({ started: 0, pages: 0 }); // his read is further along already
    expect(pages.filter((p) => p.addedBy === asha.id)).toEqual((await progressOf(here.id)).filter((p) => p.addedBy === asha.id));
  });

  it('a book the file adds gets quotes only: suggestions are for books already here', async () => {
    const { asha, shelf } = await setup();
    const done = await postKindle(asha, { libraryId: shelf.id, dryRun: true, books: [{ title: 'Unknown Book', author: 'Nobody', highlights: [hl('p. 10', at(3))] }] });
    expect(done.suggestions).toEqual([]);
    const run = await postKindle(asha, { libraryId: shelf.id, books: [{ title: 'Unknown Book', author: 'Nobody', highlights: [hl('p. 10', at(3))], accept: { start: true, page: true } }] });
    expect(run).toMatchObject({ started: 0, pages: 0 });
    expect(await rows('SELECT id FROM reads')).toEqual([]);
  });

  it('a book left out for a title too long (§16 #123) suggests nothing, and the next book’s suggestion keeps its place in the batch', async () => {
    const { asha, shelf, here } = await setup();
    const long = { title: 'x'.repeat(501), author: 'Susanna Clarke', highlights: [hl('p. 300', at(3))], accept: { start: true, page: true } };
    const piranesi = { title: 'Piranesi', author: 'Susanna Clarke', highlights: [hl('p. 145', at(4))] };
    const preview = await postKindle(asha, { libraryId: shelf.id, dryRun: true, books: [long, piranesi] });
    expect(preview).toMatchObject({ skipped: 1, tooLong: 1, matched: 1 });
    // the page ties a suggestion to the book at its place in what it posted: Piranesi is the second
    expect(preview.suggestions).toEqual([{ i: 1, title: 'Piranesi', start: daysAgo(4), page: { page: 145, at: at(4), on: daysAgo(4) } }]);
    const run = await postKindle(asha, { libraryId: shelf.id, books: [long, { ...piranesi, accept: { start: true, page: true } }] });
    expect(run).toMatchObject({ started: 1, pages: 1, tooLong: 1 });
    expect((await progressOf(here.id)).map((p) => p.page)).toEqual([145]);
    expect(await rows('SELECT title FROM items ORDER BY id')).toEqual([{ title: 'Piranesi' }]);
  });
});
