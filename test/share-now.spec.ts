// A share link's Reading now page (ARCH.md §16 #114): off for every instance until an admin says so — and off, every
// byte a link serves is what it was and the route answers as any unknown path does. On: the books inside the link
// someone is reading at the moment — a page only while progress is on for share pages, a reader only while names are —
// and the link's games and records in the order last played: never a start date, a play's date or who.
import { applyD1Migrations, createExecutionContext, env, reset, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addPastRead,
  addProgress,
  createItem,
  createLibrary,
  createShare,
  deleteRead,
  getSiteSettings,
  logPlay,
  setDisplayName,
  setWant,
  startRead,
  updateSiteSettings,
} from '../src/db/queries';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import app from '../src/index';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import { actor, as, member, openReadOf } from './member-helpers';

const ORIGIN = 'http://nalanda.test';
/** A day counted back from today, so no date here ages into or out of anything. */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
/** Every date the household's reading and playing holds: none may be served. */
const DATES = [20, 18, 7, 1, 400, 5, 3, 2].map(daysAgo);

const get = async (path: string) => {
  const res = await as(null, path);
  return { status: res.status, body: await res.text(), cache: res.headers.get('x-cache'), robots: res.headers.get('x-robots-tag') };
};

/**
 * Asha (a display name) and Ravi (none) both reading one book; a finished book, a library book being read, a game and
 * two records played on different days, a game never played, and another shelf's reading and playing — published as
 * the whole Fiction shelf.
 */
async function household() {
  const asha = await member('ashalogin', 'admin');
  const ravi = await member('ravilogin');
  await setDisplayName(env.DB, asha.id, 'Asha of the Hill');
  const shelf = await createLibrary(env.DB, 'Fiction');
  const other = await createLibrary(env.DB, 'Elsewhere');
  const make = (title: string, values: Record<string, unknown> = {}) =>
    createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', details: '{}', title, creators: 'A. Writer', notes: 'PRIVATE-NOTE', location: 'PRIVATE-LOFT', ...values });
  const both = await make('Read by both', { length: 300 });
  await startRead(env.DB, both.id, daysAgo(20), asha.id);
  await startRead(env.DB, both.id, daysAgo(18), ravi.id);
  await addProgress(env.DB, both.id, 120, asha.id);
  await addProgress(env.DB, both.id, 45, ravi.id);
  const finished = await make('Finished long ago');
  await addPastRead(env.DB, finished.id, { status: 'completed', beganOn: daysAgo(400), endedOn: daysAgo(5) }, asha.id);
  const library = await make('A library book being read', { copies: 0, length: 200 });
  await startRead(env.DB, library.id, daysAgo(3), asha.id);
  await addProgress(env.DB, library.id, 77, asha.id);
  const game = await make('Game played last week', { mediaType: 'boardgame', creators: null });
  await logPlay(env.DB, game.id, daysAgo(7), ravi.id);
  await logPlay(env.DB, game.id, daysAgo(400), ravi.id);
  const record = await make('Record played yesterday', { mediaType: 'vinyl' });
  await logPlay(env.DB, record.id, daysAgo(1), asha.id);
  const old = await make('Record played long ago', { mediaType: 'vinyl' });
  await logPlay(env.DB, old.id, daysAgo(400), asha.id);
  await make('Game never played', { mediaType: 'boardgame' });
  const away = await createItem(env.DB, { libraryId: other.id, mediaType: 'book', details: '{}', title: 'Reading on another shelf' });
  await startRead(env.DB, away.id, daysAgo(2), ravi.id);
  const awayGame = await createItem(env.DB, { libraryId: other.id, mediaType: 'boardgame', details: '{}', title: 'Played on another shelf' });
  await logPlay(env.DB, awayGame.id, daysAgo(1), ravi.id);
  const token = newShareToken();
  await createShare(env.DB, { token, name: 'Our fiction', libraryId: shelf.id });
  return { asha, ravi, shelf, token, items: { both, finished, library, game, record, old } };
}

/** Upgraded switches, then the page on with whatever else a test asks for. */
const on = (patch: Record<string, boolean> = {}) => updateSiteSettings(env.DB, { namesOnShares: false, progressOnShares: false, nowOnShares: true, ...patch });
const lines = (body: string) => [...body.matchAll(/<li><p class="share-review-item"><a href="[^"]+">([^<]+)<\/a>/g)].map((m) => m[1]);

beforeEach(() => clearSharePageCache());

describe('with the switch off — every instance until an admin turns it on', () => {
  it('a new instance and an upgraded one both start with it off', async () => {
    expect((await getSiteSettings(env.DB)).nowOnShares).toBe(false); // no row at all: the code's default
    await reset();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name.slice(0, 4) <= '0064'));
    await env.DB.prepare('INSERT INTO site_settings (id, progress_on_shares, names_on_shares, reviews_on_shares) VALUES (1, 1, 1, 1)').run();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await env.DB.prepare('SELECT now_on_shares AS v FROM site_settings WHERE id = 1').first()).toEqual({ v: 0 });
    expect(await getSiteSettings(env.DB)).toMatchObject({ nowOnShares: false, namesOnShares: true, progressOnShares: true, reviewsOnShares: true });
  });

  it('the route answers as any unknown path under the token does, and nothing links to it', async () => {
    const h = await household();
    await updateSiteSettings(env.DB, { namesOnShares: true, progressOnShares: true, reviewsOnShares: true }); // every other switch on
    const unknown = await get(`/share/${h.token}/no-such-page`);
    const now = await get(`/share/${h.token}/now`);
    expect(now.status).toBe(404);
    expect(now.body).toBe(unknown.body);
    for (const path of ['', `/items/${h.items.both.id}`, '/feed.atom', '/reviews', '/reviews.atom']) {
      const res = await get(`/share/${h.token}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.body, path).not.toMatch(/\/now\b|Reading now|Recently played/);
    }
  });

  it('every page and feed is byte for byte what it serves with the switch on, less the one link the listing gains', async () => {
    const h = await household();
    const paths = ['', `/items/${h.items.both.id}`, `/items/${h.items.game.id}`, `/items/${h.items.library.id}`, '/feed.atom', '/feed.rss', '/reviews', '/reviews.atom', '/no-such-page'];
    const capture = async () => {
      clearSharePageCache();
      const out: Record<string, string> = {};
      for (const p of paths) out[p] = (await get(`/share/${h.token}${p}`)).body;
      return out;
    };
    const link = `<a href="/share/${h.token}/now">Reading now</a>`;
    for (const reviews of [false, true]) {
      for (const names of [false, true]) {
        await updateSiteSettings(env.DB, { namesOnShares: names, progressOnShares: names, reviewsOnShares: reviews, nowOnShares: false });
        const off = await capture();
        await updateSiteSettings(env.DB, { nowOnShares: true });
        const withIt = await capture();
        for (const p of paths.filter((x) => x !== '')) expect(withIt[p], `${p} reviews=${reviews} names=${names}`).toBe(off[p]);
        // the listing gains one link — alone in its nav, or after the reviews link — and nothing in its head
        expect(withIt['']).toContain(link);
        const without = reviews ? withIt['']!.replace(link, '') : withIt['']!.replace(`<nav class="share-more" aria-label="More on this link">${link}</nav>`, '');
        expect(without, `reviews=${reviews} names=${names}`).toBe(off['']);
        expect(withIt['']!.match(/rel="alternate"/g)).toHaveLength(off['']!.match(/rel="alternate"/g)!.length);
        await updateSiteSettings(env.DB, { nowOnShares: false });
        expect(await capture()).toEqual(off);
      }
    }
  });

  it('a gift list never has the page or the link, whatever the switch says', async () => {
    const h = await household();
    await setWant(env.DB, h.items.library.id, h.asha.id, true);
    const gift = newShareToken();
    await createShare(env.DB, { token: gift, name: 'Wants', libraryId: null, wantUserId: h.asha.id });
    const before = (await get(`/share/${gift}`)).body;
    await on({ namesOnShares: true, progressOnShares: true });
    clearSharePageCache();
    expect((await get(`/share/${gift}`)).body).toBe(before);
    expect((await get(`/share/${gift}/now`)).status).toBe(404);
  });
});

describe('with the switch on', () => {
  it('lists the link’s books being read — one line a book, nobody named, no page — and what was played last, in order and undated', async () => {
    const h = await household();
    await on();
    const page = await get(`/share/${h.token}/now`);
    expect(page.status).toBe(200);
    expect(page.robots).toBe('noindex');
    expect(page.body).toContain('<meta name="robots" content="noindex"/>');
    // two books are being read — one by two people, one the household doesn't own: a line each, and the count says books
    expect(page.body).toContain('Reading now · 2 books');
    // the lists, in order: the books by title; then the record played yesterday, the game last week, the record long ago
    expect(lines(page.body)).toEqual(['A library book being read', 'Read by both', 'Record played yesterday', 'Game played last week', 'Record played long ago']);
    // a book read and not owned is listed as the app lists it, with the badge a listing gives it — and only it
    expect(page.body).toMatch(/A library book being read<\/a><small class="muted">A\. Writer<\/small><span class="pill[^"]*">Not owned<\/span>/);
    expect(page.body.match(/Not owned/g)).toHaveLength(1);
    // a finished book isn't being read; a game never played wasn't played
    expect(page.body).not.toMatch(/Finished long ago|Game never played|another shelf/);
    // nobody, no page, no bar — and no date of any kind: not a start, not a page's, not a play's; no count of plays either
    expect(page.body).not.toMatch(/Asha of the Hill|A member|class="reviewer"|ashalogin|ravilogin|PRIVATE-/);
    expect(page.body).not.toMatch(/p\. \d|progress-track|\d%/);
    for (const d of DATES) expect(page.body, d).not.toContain(d);
    expect(page.body).not.toMatch(/\d{4}-\d{2}-\d{2}|\btimes\b|\bonce\b|\bdays?\b/);
    expect(page.body).not.toMatch(/href="\/(items|libraries|login|account|now)\b/);
    expect(page.body).toContain(`<a href="/share/${h.token}/items/${h.items.both.id}">Read by both</a>`);
    expect(page.body).toContain(`<a href="/share/${h.token}">← back to Our fiction</a>`);
    expect(page.body).toContain(`<meta property="og:url" content="${ORIGIN}/share/${h.token}/now"/>`);
    expect(page.body).not.toContain('rel="alternate"'); // no feed for this page
  });

  it('shows how far along a book is only while reading progress is on for share pages: the page its own share page shows', async () => {
    const h = await household();
    await on({ progressOnShares: true });
    const page = (await get(`/share/${h.token}/now`)).body;
    expect(lines(page).filter((t) => t === 'Read by both')).toHaveLength(1);
    expect(page.replace(/\s+/g, ' ')).toContain('<span class="mono">p. 45</span> of <span class="mono">300</span> · <span class="mono">15%</span>');
    expect(page).not.toContain('p. 120'); // the latest page anyone recorded, as the item's page says — not each reader's
    const item = (await get(`/share/${h.token}/items/${h.items.both.id}`)).body;
    expect(item).toContain('p. 45');
    // the book the household doesn't own is listed, and shows no page: its own share page shows none, and that rule wins
    expect(lines(page)).toContain('A library book being read');
    expect(page).not.toMatch(/Asha of the Hill|A member|p\. 77|39%/);
    expect(page.match(/progress-track/g)).toHaveLength(1);
    const notOwned = (await get(`/share/${h.token}/items/${h.items.library.id}`)).body;
    expect(notOwned).toContain('Not owned');
    expect(notOwned).not.toMatch(/p\. 77|progress-track|Read<\/dt>/); // the item page's rule is untouched: no read claimed there
    for (const d of DATES) expect(page, d).not.toContain(d);
  });

  it('gives each reader a line, by display name or “A member”, only while names are on for share pages', async () => {
    const h = await household();
    await on({ namesOnShares: true });
    const named = (await get(`/share/${h.token}/now`)).body;
    expect(lines(named).filter((t) => t === 'Read by both')).toHaveLength(2);
    expect(named).toContain('Reading now · 2 books'); // three reads, two books
    expect(named.match(/<span class="reviewer">Asha of the Hill<\/span>/g)).toHaveLength(2); // hers of both books
    expect(named.match(/<span class="reviewer">A member<\/span>/g)).toHaveLength(1);
    expect(named).not.toMatch(/ashalogin|ravilogin|p\. \d|progress-track/); // names on, progress off: no page
    // the played list names nobody even so
    expect(named.slice(named.indexOf('Recently played'))).not.toMatch(/Asha of the Hill|A member/);
    // with progress on as well, each reader's own page
    await updateSiteSettings(env.DB, { progressOnShares: true });
    clearSharePageCache();
    const both = (await get(`/share/${h.token}/now`)).body.replace(/\s+/g, ' ');
    expect(both).toMatch(/Asha of the Hill<\/span><span><span class="mono">p\. 120<\/span> of <span class="mono">300<\/span> · <span class="mono">40%<\/span>/);
    expect(both).toMatch(/A member<\/span><span><span class="mono">p\. 45<\/span>/);
    expect(both).not.toContain('p. 77'); // her read of the book not owned: named, and no page
    for (const d of DATES) expect(both, d).not.toContain(d);
  });

  it('drops a read that ended, and an item that left the link, at the next render', async () => {
    const h = await household();
    await on({ namesOnShares: true });
    expect(await deleteRead(env.DB, h.items.both.id, await openReadOf(h.items.both.id, h.ravi), actor(h.ravi))).toBe(true);
    await env.DB.prepare('UPDATE items SET library_id = (SELECT id FROM libraries WHERE name = ?2) WHERE id = ?1').bind(h.items.record.id, 'Elsewhere').run();
    clearSharePageCache();
    const page = (await get(`/share/${h.token}/now`)).body;
    expect(lines(page)).toEqual(['A library book being read', 'Read by both', 'Game played last week', 'Record played long ago']);
    expect(page).not.toContain('A member');
    await deleteRead(env.DB, h.items.both.id, await openReadOf(h.items.both.id, h.asha), actor(h.asha));
    await deleteRead(env.DB, h.items.library.id, await openReadOf(h.items.library.id, h.asha), actor(h.asha));
    clearSharePageCache();
    const none = await get(`/share/${h.token}/now`);
    expect(none.status).toBe(200);
    expect(none.body).toContain('Nothing is being read right now.');
    expect(none.body).toContain('Reading now · 0 books');
  });

  it('the link’s own filters still decide what is inside it: one captured as owned-only lists no book the household doesn’t own', async () => {
    const h = await household();
    const owned = newShareToken();
    const unowned = newShareToken();
    await createShare(env.DB, { token: owned, name: 'On the shelves', libraryId: h.shelf.id, owned: true });
    await createShare(env.DB, { token: unowned, name: 'Read elsewhere', libraryId: h.shelf.id, owned: false });
    await on({ namesOnShares: true, progressOnShares: true });
    expect(lines((await get(`/share/${owned}/now`)).body).filter((t) => !/played/.test(t ?? ''))).toEqual(['Read by both', 'Read by both']);
    const elsewhere = (await get(`/share/${unowned}/now`)).body;
    expect(lines(elsewhere)).toEqual(['A library book being read']);
    expect(elsewhere).not.toMatch(/p\. \d|progress-track/);
  });

  it('a link that holds only books has no played list, and the played list stops at twelve', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Records');
    for (let i = 1; i <= 14; i++) {
      const item = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'vinyl', details: '{}', title: `Record ${String(i).padStart(2, '0')}` });
      await logPlay(env.DB, item.id, daysAgo(30 - i), asha.id);
    }
    const all = newShareToken();
    const books = newShareToken();
    await createShare(env.DB, { token: all, name: 'Records', libraryId: shelf.id });
    await createShare(env.DB, { token: books, name: 'Books only', libraryId: shelf.id, mediaType: 'book' });
    await on();
    const played = lines((await get(`/share/${all}/now`)).body);
    expect(played).toHaveLength(12);
    expect(played[0]).toBe('Record 14');
    expect(played[11]).toBe('Record 03');
    const bookish = (await get(`/share/${books}/now`)).body;
    expect(bookish).not.toMatch(/Recently played|Record \d/);
    expect(bookish).toContain('Nothing is being read right now.');
  });

  it('costs two D1 calls, whatever the switches', async () => {
    const h = await household();
    for (const patch of [{}, { namesOnShares: true, progressOnShares: true }] as Array<Record<string, boolean>>) {
      await on(patch);
      clearSharePageCache();
      const budget = { left: 1000 };
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`${ORIGIN}/share/${h.token}/now`), { ...env, DB: budgeted(env.DB, budget) } as Bindings, ctx);
      expect(res.status).toBe(200);
      await res.text();
      await waitOnExecutionContext(ctx);
      expect(1000 - budget.left).toBe(2); // the link with the household's switches, then both lists in one batch
    }
  });

  it('is in the household’s language, its own strings only', async () => {
    const h = await household();
    await on({ namesOnShares: true, language: 'hi' } as never);
    const page = (await get(`/share/${h.token}/now`)).body;
    expect(page).toContain('<html lang="hi">');
    expect(page).toContain('अभी पढ़ा जा रहा है');
    expect(page).toContain('Read by both');
    expect(page).toContain('Asha of the Hill');
  });
});

describe('the switch', () => {
  it('is an admin’s, on Shared links, and a change shows at once on the isolate that took it', async () => {
    const h = await household();
    expect((await get(`/share/${h.token}/now`)).status).toBe(404);
    expect((await get(`/share/${h.token}`)).cache).toBe('miss');
    expect((await as(h.ravi, '/shares/settings', { body: { setting: 'now', nowOnShares: 'on' } })).status).toBe(403);
    expect((await getSiteSettings(env.DB)).nowOnShares).toBe(false);
    const settings = await (await as(h.asha, '/shares')).text();
    expect(settings).toContain('name="nowOnShares" value="on"/>');
    expect(settings).toContain('someone in the household is reading right now');
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'now', nowOnShares: 'on' } })).status).toBe(302);
    expect(await getSiteSettings(env.DB)).toMatchObject({ nowOnShares: true, reviewsOnShares: false, progressOnShares: false, namesOnShares: true });
    const listing = await get(`/share/${h.token}`);
    expect(listing.cache).toBe('miss'); // the POST emptied this isolate's cache, as the progress and names switches do
    expect(listing.body).toContain(`href="/share/${h.token}/now"`);
    expect((await get(`/share/${h.token}/now`)).status).toBe(200);
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'now' } })).status).toBe(302);
    expect(await getSiteSettings(env.DB)).toMatchObject({ nowOnShares: false, namesOnShares: true });
    expect((await get(`/share/${h.token}/now`)).status).toBe(404);
    expect((await get(`/share/${h.token}`)).body).not.toContain('/now');
  });
});
