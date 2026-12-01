// A share link's Ratings and reviews page and its two feeds (ARCH.md §16 #113): off for every instance until an admin
// says so — and off, every byte a link serves is what it was and the routes answer as any unknown path does. On: one
// entry per member's rating or review of an item inside the link, dated by the day it was written, signed only while
// names are on, and never anything the item's own share page keeps back.
import { applyD1Migrations, createExecutionContext, env, reset, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addPastRead,
  createItem,
  createLibrary,
  createShare,
  deleteItem,
  getSiteSettings,
  setDisplayName,
  setWant,
  updateItemWithTags,
  updateSiteSettings,
} from '../src/db/queries';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import app from '../src/index';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import { as, member, reviewsOf, type Member } from './member-helpers';

const ORIGIN = 'http://nalanda.test';
/** A day counted back from today, so no date here ages into or out of anything. */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

const get = async (path: string) => {
  const res = await as(null, path);
  return { status: res.status, type: res.headers.get('content-type') ?? '', body: await res.text(), cache: res.headers.get('x-cache'), robots: res.headers.get('x-robots-tag') };
};
const review = (itemId: number, who: Member, rating: number | null, text: string | null) =>
  updateItemWithTags(env.DB, itemId, {}, [], undefined, who.id, { rating, review: text });
/** Puts a review's own times where a test wants them: the text's, the rating's. */
const written = (itemId: number, who: Member, at: { reviewed?: string; rated?: string }) =>
  env.DB.prepare('UPDATE reviews SET reviewed_at = coalesce(?3, reviewed_at), rated_at = coalesce(?4, rated_at) WHERE item_id = ?1 AND user_id = ?2')
    .bind(itemId, who.id, at.reviewed ?? null, at.rated ?? null)
    .run();

/**
 * A household of two — Asha with a display name, Ravi without — and a shelf of books each has rated or reviewed, one
 * of them not owned, one on another shelf, published as a link filtered to books.
 */
async function household() {
  const asha = await member('ashalogin', 'admin');
  const ravi = await member('ravilogin');
  await setDisplayName(env.DB, asha.id, 'Asha of the Hill');
  const shelf = await createLibrary(env.DB, 'Fiction');
  const other = await createLibrary(env.DB, 'Elsewhere');
  const make = (title: string, values: Record<string, unknown> = {}) =>
    createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', details: '{}', title, creators: 'A. Writer', notes: 'PRIVATE-NOTE', location: 'PRIVATE-LOFT', ...values });
  const both = await make('Both wrote');
  await review(both.id, asha, 8, 'Asha thought it <fine> & said so.');
  await review(both.id, ravi, 5, 'Ravi was less sure.');
  await written(both.id, asha, { reviewed: `${daysAgo(40)} 21:43:07`, rated: `${daysAgo(90)} 08:00:00` });
  await written(both.id, ravi, { reviewed: `${daysAgo(10)} 06:15:59` });
  const ratedOnly = await make('Only rated');
  await review(ratedOnly.id, ravi, 9, null);
  await written(ratedOnly.id, ravi, { rated: `${daysAgo(25)} 13:13:13` });
  const notOwned = await make('From the library', { copies: 0 });
  await review(notOwned.id, asha, null, 'Borrowed, and worth it.');
  await written(notOwned.id, asha, { reviewed: `${daysAgo(3)} 10:10:10` });
  // a read whose dates no public page may carry, on a reviewed book
  await addPastRead(env.DB, both.id, { status: 'completed', beganOn: '2012-03-04', endedOn: '2012-05-06' }, ravi.id);
  const game = await make('A game on the shelf', { mediaType: 'boardgame' });
  await review(game.id, asha, 7, 'Outside a books-only link.');
  const elsewhere = await createItem(env.DB, { libraryId: other.id, mediaType: 'book', details: '{}', title: 'On another shelf' });
  await review(elsewhere.id, asha, 6, 'Outside the link’s shelf.');
  const token = newShareToken();
  await createShare(env.DB, { token, name: 'Our fiction', libraryId: shelf.id, mediaType: 'book' });
  return { asha, ravi, shelf, token, items: { both, ratedOnly, notOwned, game, elsewhere } };
}

const on = (patch: Record<string, boolean> = {}) => updateSiteSettings(env.DB, { reviewsOnShares: true, ...patch });

beforeEach(() => clearSharePageCache());

describe('with the switch off — every instance until an admin turns it on', () => {
  it('a new instance and an upgraded one both start with it off', async () => {
    expect((await getSiteSettings(env.DB)).reviewsOnShares).toBe(false); // no row at all: the code's default
    // an instance from before the column, with every other share switch on: the migration adds it off
    await reset();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name.slice(0, 4) <= '0063'));
    await env.DB.prepare('INSERT INTO site_settings (id, progress_on_shares, names_on_shares, names_to_connections, goals_to_connections) VALUES (1, 1, 1, 1, 1)').run();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await env.DB.prepare('SELECT reviews_on_shares AS v FROM site_settings WHERE id = 1').first()).toEqual({ v: 0 });
    expect(await getSiteSettings(env.DB)).toMatchObject({ reviewsOnShares: false, namesOnShares: true, progressOnShares: true });
  });

  it('the routes answer as any unknown path under the token does, and nothing links to them', async () => {
    const h = await household();
    await updateSiteSettings(env.DB, { namesOnShares: true, progressOnShares: true }); // every older switch on: still nothing
    const unknown = await get(`/share/${h.token}/no-such-page`);
    expect(unknown.status).toBe(404);
    for (const path of ['reviews', 'reviews?page=2', 'reviews.atom', 'reviews.rss']) {
      const res = await get(`/share/${h.token}/${path}`);
      expect(res.status, path).toBe(404);
      expect(res.body, path).toBe(unknown.body);
      expect(res.body, path).not.toContain('Our fiction');
    }
    for (const path of ['', `/items/${h.items.both.id}`, '/feed.atom', '/feed.rss']) {
      const res = await get(`/share/${h.token}${path}`);
      expect(res.status).toBe(200);
      expect(res.body, path).not.toMatch(/\/reviews|share-more/);
      expect(res.body.match(/rel="alternate"/g) ?? [], path).toHaveLength(path === '' ? 2 : 0);
    }
  });

  it('every page and feed is byte for byte what it serves with the switch on, less the one link and two alternates the listing gains', async () => {
    const h = await household();
    const paths = ['', '?page=2', `/items/${h.items.both.id}`, `/items/${h.items.notOwned.id}`, '/feed.atom', '/feed.rss', '/no-such-page'];
    const capture = async () => {
      clearSharePageCache();
      const out: Record<string, string> = {};
      for (const p of paths) out[p] = (await get(`/share/${h.token}${p}`)).body;
      return out;
    };
    for (const names of [false, true]) {
      await updateSiteSettings(env.DB, { namesOnShares: names, reviewsOnShares: false });
      const off = await capture();
      await on();
      const withIt = await capture();
      // the item pages, both feeds and the 404 don't know the switch exists
      // (a page past the listing's last is a redirect to it, with no body, either way — §16 #19)
      for (const p of paths.filter((x) => x !== '')) expect(withIt[p], `${p} names=${names}`).toBe(off[p]);
      // the listing gains exactly a nav and two <link>s — take them out and it is the page it was
      const nav = `<nav class="share-more" aria-label="More on this link"><a href="/share/${h.token}/reviews">Ratings and reviews</a></nav>`;
      const links =
        `<link rel="alternate" type="application/atom+xml" title="Our fiction — Ratings and reviews — Atom" href="/share/${h.token}/reviews.atom"/>` +
        `<link rel="alternate" type="application/rss+xml" title="Our fiction — Ratings and reviews — RSS" href="/share/${h.token}/reviews.rss"/>`;
      for (const p of ['']) {
        expect(withIt[p]).toContain(nav);
        expect(withIt[p]).toContain(links);
        expect(withIt[p]!.replace(nav, '').replace(links, ''), `${p} names=${names}`).toBe(off[p]);
      }
      // and off again, it is all back
      await updateSiteSettings(env.DB, { reviewsOnShares: false });
      expect(await capture()).toEqual(off);
    }
  });

  it('a gift list never has the page, the feeds or the link, whatever the switch says', async () => {
    const h = await household();
    await setWant(env.DB, h.items.notOwned.id, h.asha.id, true);
    const gift = newShareToken();
    await createShare(env.DB, { token: gift, name: 'Wants', libraryId: null, wantUserId: h.asha.id });
    const before = (await get(`/share/${gift}`)).body;
    await on({ namesOnShares: true });
    clearSharePageCache();
    expect((await get(`/share/${gift}`)).body).toBe(before);
    for (const path of ['reviews', 'reviews.atom', 'reviews.rss']) expect((await get(`/share/${gift}/${path}`)).status, path).toBe(404);
  });
});

describe('with the switch on', () => {
  it('lists each member’s rating or review of an item inside the link, newest first, by the day it was written — unsigned while names are off', async () => {
    const h = await household();
    await on({ namesOnShares: false });
    const page = await get(`/share/${h.token}/reviews`);
    expect(page.status).toBe(200);
    expect(page.robots).toBe('noindex');
    expect(page.body).toContain('<meta name="robots" content="noindex"/>');
    expect(page.body).toContain('4 entries');
    // newest first: the library book's review, Ravi's words, his rating alone, Asha's words
    const order = ['Borrowed, and worth it.', 'Ravi was less sure.', 'Only rated', 'Asha thought it &lt;fine&gt; &amp; said so.'].map((x) => page.body.indexOf(x));
    expect(order.every((i) => i > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // the day each was written, and never the time of day; a rating alone is dated by its own time, words by theirs
    for (const d of [3, 10, 25, 40]) expect(page.body).toContain(`<time class="mono muted" datetime="${daysAgo(d)}">${daysAgo(d)}</time>`);
    expect(page.body).not.toContain(daysAgo(90)); // Asha's rating is older than her words: the entry is dated by the words
    expect(page.body).not.toMatch(/21:43|06:15|13:13|10:10:10|T\d\d:\d\d/);
    // a rating with no words is an entry, with its stars
    expect(page.body).toMatch(/Only rated[\s\S]*?<span class="rating">★★★★½<\/span>/);
    // a book the household doesn't own says so, as its own page does
    expect(page.body).toMatch(/From the library<\/a>.*?Not owned/s);
    // only what the link holds: not the game its filter leaves out, nor another shelf's book
    expect(page.body).not.toMatch(/A game on the shelf|Outside a books-only|On another shelf|Outside the link/);
    // unsigned: no display name, no "A member", and never a username, a note, a place or a read's date
    expect(page.body).not.toMatch(/Asha of the Hill|A member|class="reviewer"|ashalogin|ravilogin|PRIVATE-|2012-0/);
    expect(page.body).not.toMatch(/href="\/(items|libraries|login|account)\b/);
    // it links to each item's share page and back to the listing, and names its feeds
    expect(page.body).toContain(`<a href="/share/${h.token}/items/${h.items.both.id}">Both wrote</a>`);
    expect(page.body).toContain(`href="/share/${h.token}/reviews.atom"`);
    expect(page.body).toContain(`<a href="/share/${h.token}">← back to Our fiction</a>`);
    expect(page.body).toContain(`<meta property="og:url" content="${ORIGIN}/share/${h.token}/reviews"/>`);
  });

  it('signs each entry with the display name — or “A member” — only while names are on for share pages', async () => {
    const h = await household();
    await on({ namesOnShares: true });
    const page = (await get(`/share/${h.token}/reviews`)).body;
    expect(page.match(/<span class="reviewer">Asha of the Hill<\/span>/g)).toHaveLength(2);
    expect(page.match(/<span class="reviewer">A member<\/span>/g)).toHaveLength(2); // Ravi has no display name
    expect(page).not.toMatch(/ashalogin|ravilogin/);
    const atom = (await get(`/share/${h.token}/reviews.atom`)).body;
    expect(atom).toContain('<summary>Asha of the Hill · A. Writer</summary>'); // her words on the library book: no rating
    expect(atom).toContain('<summary>A member · A. Writer · Rated 9/10</summary>');
    expect(atom).not.toMatch(/ashalogin|ravilogin/);
    // names off again: the same entries, unsigned, under the same ids
    const ids = (xml: string) => [...xml.matchAll(/<id>([^<]+#review-\d+)<\/id>/g)].map((m) => m[1]);
    await updateSiteSettings(env.DB, { namesOnShares: false });
    clearSharePageCache();
    const unsigned = (await get(`/share/${h.token}/reviews.atom`)).body;
    expect(unsigned).not.toMatch(/Asha of the Hill|A member/);
    expect(ids(unsigned)).toEqual(ids(atom));
    expect(ids(atom)).toHaveLength(4);
    // and a new display name changes no id either
    await updateSiteSettings(env.DB, { namesOnShares: true });
    await setDisplayName(env.DB, h.asha.id, 'Asha R.');
    clearSharePageCache();
    const renamed = (await get(`/share/${h.token}/reviews.atom`)).body;
    expect(renamed).toContain('Asha R.');
    expect(renamed).not.toContain('Asha of the Hill');
    expect(ids(renamed)).toEqual(ids(atom));
  });

  it('serves the same entries as Atom and RSS: the item’s public fields, the day, a stable id — and nothing private', async () => {
    const h = await household();
    await env.DB.prepare("UPDATE items SET cover_key = 'cover-key-9' WHERE id = ?1").bind(h.items.both.id).run();
    await on({ namesOnShares: false });
    const atom = await get(`/share/${h.token}/reviews.atom`);
    expect(atom.status).toBe(200);
    expect(atom.type).toBe('application/atom+xml; charset=utf-8');
    expect(atom.robots).toBe('noindex');
    expect(atom.body).toContain('<title>Our fiction — Ratings and reviews</title>');
    expect(atom.body).toContain(`<link href="${ORIGIN}/share/${h.token}/reviews"/>`);
    expect(atom.body).toContain(`<link rel="self" type="application/atom+xml" href="${ORIGIN}/share/${h.token}/reviews.atom"/>`);
    const ashas = (await reviewsOf(h.items.both.id)).find((r) => r.userId === h.asha.id)!;
    expect(atom.body).toContain(`<id>${ORIGIN}/share/${h.token}/reviews#review-${ashas.id}</id>`);
    expect(atom.body).toContain(`<link href="${ORIGIN}/share/${h.token}/items/${h.items.both.id}"/>`);
    expect(atom.body).toContain(`<updated>${daysAgo(40)}T00:00:00Z</updated>`);
    expect(atom.body).toContain(`<updated>${daysAgo(3)}T00:00:00Z</updated>`); // the feed's own: its newest entry's day
    expect(atom.body).toContain('<summary>A. Writer · Rated 8/10</summary>');
    expect(atom.body).toContain(`&lt;img src=&quot;${ORIGIN}/covers/cover-key-9&quot;`);
    expect(atom.body).toContain('Asha thought it &amp;lt;fine&amp;gt; &amp;amp; said so.');
    expect(atom.body.match(/<entry>/g)).toHaveLength(4);
    const rss = await get(`/share/${h.token}/reviews.rss`);
    expect(rss.type).toBe('application/rss+xml; charset=utf-8');
    expect(rss.body.match(/<item>/g)).toHaveLength(4);
    expect(rss.body).toContain(`<guid isPermaLink="true">${ORIGIN}/share/${h.token}/reviews#review-${ashas.id}</guid>`);
    expect(rss.body).toContain(`<pubDate>${new Date(`${daysAgo(40)}T00:00:00Z`).toUTCString()}</pubDate>`);
    for (const body of [atom.body, rss.body]) {
      expect(body).not.toMatch(/PRIVATE-|ashalogin|ravilogin|2012-0|Asha of the Hill|A member|On another shelf|A game on the shelf/);
      expect(body).not.toMatch(/T(?!00:00:00Z)\d\d:\d\d:\d\d|21:43|06:15|13:13/); // a day, never a time of day
    }
  });

  it('carries twenty entries a feed and a page, newest first, each page cached on its own', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Books');
    for (let i = 1; i <= 23; i++) {
      const item = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', details: '{}', title: `Book ${String(i).padStart(2, '0')}` });
      await review(item.id, asha, (i % 10) + 1, null);
      await written(item.id, asha, { rated: `${daysAgo(100 - i)} 12:00:00` });
    }
    const token = newShareToken();
    await createShare(env.DB, { token, name: 'Books', libraryId: shelf.id });
    await on();
    const atom = (await get(`/share/${token}/reviews.atom`)).body;
    const titles = [...atom.matchAll(/<entry>\s*<title>([^<]+)<\/title>/g)].map((m) => m[1]);
    expect(titles).toHaveLength(20);
    expect(titles[0]).toBe('Book 23');
    expect(titles[19]).toBe('Book 04');
    const first = await get(`/share/${token}/reviews`);
    expect(first.cache).toBe('miss');
    expect(first.body).toContain('23 entries');
    expect(first.body).toContain('Book 23');
    expect(first.body).not.toContain('Book 03');
    expect(first.body).toContain(`href="/share/${token}/reviews?page=2"`);
    const second = await get(`/share/${token}/reviews?page=2`);
    expect(second.cache).toBe('miss'); // its own slot, not page one's
    expect(second.body).toContain('Book 03');
    expect(second.body).not.toContain('Book 23');
    expect((await get(`/share/${token}/reviews?page=2&junk=1`)).cache).toBe('hit');
    // past the end: sent to the last page, from memory — never rendered, or cached, under the number asked for
    const past = await as(null, `/share/${token}/reviews?page=99`);
    expect([past.status, past.headers.get('location')]).toEqual([302, `/share/${token}/reviews?page=2`]);
    expect((await as(null, `/share/${token}/reviews?page=12345`)).status).toBe(302);
    expect((await get(`/share/${token}/reviews?page=2`)).cache).toBe('hit');
  });

  it('drops a review that was removed, and an item that left the link, at the next render', async () => {
    const h = await household();
    await on();
    expect((await get(`/share/${h.token}/reviews`)).body).toContain('4 entries');
    // a mutation through the app clears the page cache; these go straight to the database, so the test clears it
    await review(h.items.ratedOnly.id, h.ravi, null, null); // both empty: the review is deleted
    await env.DB.prepare("UPDATE items SET media_type = 'other' WHERE id = ?1").bind(h.items.notOwned.id).run(); // out of a books-only link
    clearSharePageCache();
    const after = (await get(`/share/${h.token}/reviews`)).body;
    expect(after).toContain('2 entries');
    expect(after).not.toMatch(/Only rated|From the library|Borrowed, and worth it/);
    await deleteItem(env.DB, h.items.both.id);
    clearSharePageCache();
    const empty = await get(`/share/${h.token}/reviews`);
    expect(empty.status).toBe(200);
    expect(empty.body).toContain('No ratings or reviews yet.');
    expect((await get(`/share/${h.token}/reviews.atom`)).body).not.toContain('<entry>');
  });

  it('costs two D1 calls — the link with the household’s switches, then the entries and their count', async () => {
    const h = await household();
    await on({ namesOnShares: true });
    for (const path of ['/reviews', '/reviews.atom', '/reviews.rss', '']) {
      clearSharePageCache();
      const budget = { left: 1000 };
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`${ORIGIN}/share/${h.token}${path}`), { ...env, DB: budgeted(env.DB, budget) } as Bindings, ctx);
      expect(res.status, path).toBe(200);
      await res.text();
      await waitOnExecutionContext(ctx);
      // the listing reads its switches in the call that read the link: three as before (the link, its count, its page) and the Wanted badges
      expect(1000 - budget.left, path).toBe(path === '' ? 4 : 2);
    }
  });

  it('is in the household’s language, its own strings only', async () => {
    const h = await household();
    await on({ namesOnShares: true, language: 'hi' } as never);
    const page = (await get(`/share/${h.token}/reviews`)).body;
    expect(page).toContain('<html lang="hi">');
    expect(page).toContain('रेटिंग और समीक्षाएँ');
    expect(page).toContain('Ravi was less sure.'); // what a member wrote is never translated
    expect(page).toContain('Asha of the Hill');
  });
});

describe('the switch', () => {
  it('is an admin’s, on Shared links, and a change shows at once on the isolate that took it', async () => {
    const h = await household();
    expect((await get(`/share/${h.token}/reviews`)).status).toBe(404);
    expect((await get(`/share/${h.token}`)).cache).toBe('miss'); // the listing is cached now, without the link
    expect((await as(h.ravi, '/shares/settings', { body: { setting: 'reviews', reviewsOnShares: 'on' } })).status).toBe(403);
    expect((await getSiteSettings(env.DB)).reviewsOnShares).toBe(false);
    const settings = await (await as(h.asha, '/shares')).text();
    expect(settings).toContain('name="reviewsOnShares" value="on"/>'); // unchecked
    expect(settings).toContain('the day it was written');
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'reviews', reviewsOnShares: 'on' } })).status).toBe(302);
    expect(await getSiteSettings(env.DB)).toMatchObject({ reviewsOnShares: true, progressOnShares: false, namesOnShares: true });
    // the successful POST emptied this isolate's cache, as it does for the progress and names switches
    const listing = await get(`/share/${h.token}`);
    expect(listing.cache).toBe('miss');
    expect(listing.body).toContain(`href="/share/${h.token}/reviews"`);
    expect((await get(`/share/${h.token}/reviews`)).status).toBe(200);
    expect(await (await as(h.asha, '/shares')).text()).toContain('name="reviewsOnShares" value="on" checked=""/>');
    // off again — the unchecked box sends nothing — and it is gone at once, without touching the other switches
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'reviews' } })).status).toBe(302);
    expect(await getSiteSettings(env.DB)).toMatchObject({ reviewsOnShares: false, progressOnShares: false, namesOnShares: true });
    expect((await get(`/share/${h.token}/reviews`)).status).toBe(404);
    expect((await get(`/share/${h.token}`)).body).not.toContain('/reviews');
  });
});
