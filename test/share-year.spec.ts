// A share link's Year in review and its members' reading goals (ARCH.md §16 #115): two switches, off for every
// instance until an admin says so — and off, every byte a link serves is what it was and the routes answer as any
// unknown path does. On: the household's year counted over the items inside the link alone, by the app's own counter;
// goals only by display name, only with names on. Every date here is counted from the year the test runs in.
import { applyD1Migrations, createExecutionContext, env, reset, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  addPastRead,
  createItem,
  createLibrary,
  createShare,
  deleteUser,
  getSiteSettings,
  logPlay,
  setDisplayName,
  setGoal,
  setItemTags,
  setWant,
  shareYear,
  shareYears,
  tagsForItem,
  updateItemWithTags,
  updateSiteSettings,
  yearInReview,
} from '../src/db/queries';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import app from '../src/index';
import { newShareToken, shareFilters } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import { actor, as, member, type Member } from './member-helpers';

const ORIGIN = 'http://nalanda.test';
/** This year as the test finds it, and the one before: whatever day it runs on, last year is whole and over. */
const THIS = new Date().getUTCFullYear();
const LAST = THIS - 1;
const OLD = THIS - 7;

const get = async (path: string) => {
  const res = await as(null, path);
  return { status: res.status, body: await res.text(), cache: res.headers.get('x-cache'), robots: res.headers.get('x-robots-tag') };
};
const finished = (itemId: number, who: Member, endedOn: string, beganOn: string | null = null) =>
  addPastRead(env.DB, itemId, { status: 'completed', beganOn, endedOn }, who.id);
/** A member's rating of an item; the write takes the item's tags with it, so they are handed back as they stand. */
const rate = async (itemId: number, who: Member, rating: number) =>
  updateItemWithTags(env.DB, itemId, {}, await tagsForItem(env.DB, itemId), undefined, who.id, { rating, review: null });
/** The text of a page, tags out and whitespace folded, so a figure and its label read as one line. */
const text = (body: string) => body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

/**
 * Asha and Mira have display names, Ravi none. On Fiction, last year: Dune finished twice (Asha, Ravi), Emma and
 * Persuasion once each; a library book the household doesn't own, finished and rated all the same; a game and a record played. Another shelf has its
 * own reading and playing, which the link must never count. `thisYear` adds one finish on 1 January of this year.
 */
async function household(opts: { thisYear: boolean } = { thisYear: true }) {
  const asha = await member('ashalogin', 'admin');
  const ravi = await member('ravilogin');
  const mira = await member('miralogin');
  await setDisplayName(env.DB, asha.id, 'Asha of the Hill');
  await setDisplayName(env.DB, mira.id, 'Mira');
  const shelf = await createLibrary(env.DB, 'Fiction');
  const other = await createLibrary(env.DB, 'Elsewhere');
  const make = (title: string, values: Record<string, unknown> = {}) =>
    createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', details: '{}', title, notes: 'PRIVATE-NOTE', location: 'PRIVATE-LOFT', ...values });
  const dune = await make('Dune', { creators: 'Frank Herbert', length: 600 });
  await setItemTags(env.DB, dune.id, ['sci-fi', 'desert']);
  await finished(dune.id, asha, `${LAST}-02-10`, `${LAST}-02-03`);
  await finished(dune.id, ravi, `${LAST}-02-20`);
  await rate(dune.id, asha, 10);
  await rate(dune.id, ravi, 8);
  const emma = await make('Emma', { creators: 'Jane Austen', length: 400 });
  await setItemTags(env.DB, emma.id, ['classics']);
  await finished(emma.id, asha, `${LAST}-07-04`);
  await rate(emma.id, asha, 6);
  const persuasion = await make('Persuasion', { creators: 'Jane Austen' });
  await finished(persuasion.id, mira, `${LAST}-07-30`);
  const library = await make('A library book', { creators: 'Ghost Writer', length: 999, copies: 0 });
  await finished(library.id, asha, `${LAST}-05-05`);
  await rate(library.id, asha, 10);
  const ancient = await make('Read years ago', { creators: 'Old Hand', length: 100 });
  await finished(ancient.id, asha, `${OLD}-06-06`);
  const game = await make('Catan', { mediaType: 'boardgame' });
  for (const day of ['03-01', '03-08', '11-30']) await logPlay(env.DB, game.id, `${LAST}-${day}`, ravi.id);
  const record = await make('Kind of Blue', { mediaType: 'vinyl', creators: 'Miles Davis' });
  await logPlay(env.DB, record.id, `${LAST}-12-31`, asha.id);
  // outside the link: another shelf's reading and playing
  const away = await createItem(env.DB, { libraryId: other.id, mediaType: 'book', details: '{}', title: 'Outside book', creators: 'Other Author', length: 5000 });
  await setItemTags(env.DB, away.id, ['secret-tag']);
  await finished(away.id, asha, `${LAST}-03-03`);
  await rate(away.id, asha, 2);
  const awayGame = await createItem(env.DB, { libraryId: other.id, mediaType: 'boardgame', details: '{}', title: 'Outside game' });
  for (let i = 1; i <= 9; i++) await logPlay(env.DB, awayGame.id, `${LAST}-04-0${i}`, ravi.id);
  let fresh = null;
  if (opts.thisYear) {
    fresh = await make('Finished on new year’s day', { creators: 'Early Bird', length: 50 });
    await finished(fresh.id, ravi, `${THIS}-01-01`);
  }
  // goals for last year: Asha's counts all four of her finishes, on any shelf, owned or not; Ravi has no display name
  await setGoal(env.DB, asha.id, LAST, 24, actor(asha));
  await setGoal(env.DB, mira.id, LAST, 5, actor(mira));
  await setGoal(env.DB, ravi.id, LAST, 13, actor(ravi));
  const token = newShareToken();
  const share = await createShare(env.DB, { token, name: 'Our fiction', libraryId: shelf.id });
  return { asha, ravi, mira, shelf, other, token, share, items: { dune, emma, persuasion, library, game, record, away, fresh } };
}

/** Upgraded switches, then the year pages on with whatever else a test asks for. */
const on = (patch: Record<string, boolean> = {}) =>
  updateSiteSettings(env.DB, { namesOnShares: false, progressOnShares: false, yearOnShares: true, ...patch });

beforeEach(() => clearSharePageCache());

describe('with the switches off — every instance until an admin turns them on', () => {
  it('a new instance and an upgraded one both start with both off', async () => {
    expect(await getSiteSettings(env.DB)).toMatchObject({ yearOnShares: false, goalsOnShares: false }); // no row: the code's defaults
    await reset();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS.filter((m) => m.name.slice(0, 4) <= '0065'));
    await env.DB.prepare('INSERT INTO site_settings (id, progress_on_shares, names_on_shares, goals_to_connections, reviews_on_shares, now_on_shares) VALUES (1, 1, 1, 1, 1, 1)').run();
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
    expect(await env.DB.prepare('SELECT year_on_shares AS y, goals_on_shares AS g FROM site_settings WHERE id = 1').first()).toEqual({ y: 0, g: 0 });
    expect(await getSiteSettings(env.DB)).toMatchObject({ yearOnShares: false, goalsOnShares: false, namesOnShares: true, goalsToConnections: true, nowOnShares: true });
  });

  it('the routes answer as any unknown path under the token does, and nothing links to them — goals on or not', async () => {
    const h = await household();
    await updateSiteSettings(env.DB, { namesOnShares: true, progressOnShares: true, reviewsOnShares: true, nowOnShares: true, goalsOnShares: true });
    const unknown = await get(`/share/${h.token}/no-such-page`);
    for (const path of ['year', `year/${LAST}`, `year/${THIS}`]) {
      const res = await get(`/share/${h.token}/${path}`);
      expect(res.status, path).toBe(404);
      expect(res.body, path).toBe(unknown.body);
    }
    for (const path of ['', `/items/${h.items.dune.id}`, '/feed.atom', '/reviews', '/now']) {
      const res = await get(`/share/${h.token}${path}`);
      expect(res.status, path).toBe(200);
      expect(res.body, path).not.toMatch(/\/year\b|Year in review|of 24|Reading goals/);
    }
  });

  it('every page and feed is byte for byte what it serves with the switches on, less the one link the listing gains', async () => {
    const h = await household();
    const paths = ['', `/items/${h.items.dune.id}`, `/items/${h.items.game.id}`, `/items/${h.items.library.id}`, '/feed.atom', '/feed.rss', '/reviews', '/reviews.rss', '/now', '/no-such-page'];
    const capture = async () => {
      clearSharePageCache();
      const out: Record<string, string> = {};
      for (const p of paths) out[p] = (await get(`/share/${h.token}${p}`)).body;
      return out;
    };
    const link = `<a href="/share/${h.token}/year">Year in review</a>`;
    for (const others of [false, true]) {
      await updateSiteSettings(env.DB, { namesOnShares: others, progressOnShares: others, reviewsOnShares: others, nowOnShares: others, yearOnShares: false, goalsOnShares: false });
      const off = await capture();
      for (const goals of [false, true]) {
        await updateSiteSettings(env.DB, { yearOnShares: true, goalsOnShares: goals });
        const withIt = await capture();
        for (const p of paths.filter((x) => x !== '')) expect(withIt[p], `${p} others=${others} goals=${goals}`).toBe(off[p]);
        expect(withIt['']).toContain(link);
        const without = others ? withIt['']!.replace(link, '') : withIt['']!.replace(`<nav class="share-more" aria-label="More on this link">${link}</nav>`, '');
        expect(without, `others=${others} goals=${goals}`).toBe(off['']);
      }
      // the goals switch alone, with the year pages off, changes nothing at all
      await updateSiteSettings(env.DB, { yearOnShares: false, goalsOnShares: true });
      expect(await capture()).toEqual(off);
    }
  });

  it('a gift list never has the pages or the link, whatever the switches say', async () => {
    const h = await household();
    await setWant(env.DB, h.items.library.id, h.asha.id, true);
    const gift = newShareToken();
    await createShare(env.DB, { token: gift, name: 'Wants', libraryId: null, wantUserId: h.asha.id });
    const before = (await get(`/share/${gift}`)).body;
    await on({ namesOnShares: true, goalsOnShares: true });
    clearSharePageCache();
    expect((await get(`/share/${gift}`)).body).toBe(before);
    for (const path of ['year', `year/${LAST}`]) expect((await get(`/share/${gift}/${path}`)).status, path).toBe(404);
  });
});

describe('with the year pages on', () => {
  it('shows the household’s year counted over the link’s own items — and nothing outside it, nobody, no date', async () => {
    const h = await household();
    await on();
    const page = await get(`/share/${h.token}/year/${LAST}`);
    expect(page.status).toBe(200);
    expect(page.robots).toBe('noindex');
    expect(page.body).toContain('<meta name="robots" content="noindex"/>');
    const said = text(page.body);
    // five finishes inside the link — Dune twice, Emma, Persuasion, and the library book, which counts though the
    // household doesn't own it, as the app counts it — and the pages of those with a length
    expect(said).toContain('5 Books finished');
    expect(said).toContain('2,599 Pages read 1 book with no length');
    // the chart's table: two in February, one in May, two in July, none elsewhere — a count a month, and that is all
    expect(said).toContain('February 2 1200');
    expect(said).toContain('July 2 400');
    expect(said).toContain('May 1 999'); // the library book's month: not owned, and counted
    expect(said).toContain('March 0 0'); // the other shelf's finish
    // authors by books, then finishes; tags on the link's books only
    expect(said).toMatch(/Most-read authors Jane Austen 2 books Frank Herbert 1 book · 2 finishes Ghost Writer 1 book/);
    for (const tag of ['sci-fi', 'desert', 'classics']) expect(page.body).toContain(`<span class="tag yr-name">${tag}</span>`);
    // ratings: Asha's 10 and Ravi's 8 of Dune, Asha's 6 of Emma and her 10 of the library book — 8.5 on average;
    // Dune's own average is 9
    expect(said).toContain('Average rating given ★★★★½ 4.3 out of 5 Highest rated'); // the average, not how many ratings made it
    expect(said).not.toMatch(/from \d+ ratings?/);
    expect(said).toMatch(/Highest rated A library book .*?5\.0 out of 5 Dune .*?4\.5 out of 5 Emma .*?3\.0 out of 5/);
    expect(said).toContain('Longest A library book 999 pages');
    expect(said).toContain('Shortest Emma 400 pages');
    // plays: the link's game and record, counted and named — never the other shelf's nine
    expect(said).toMatch(/Records 1 Spin 1 vinyl Most played Kind of Blue once/);
    expect(said).toMatch(/Games 3 Plays 1 board game Most played Catan 3 times/);
    // every title links to its own share page, and nothing leads into the app
    expect(page.body).toContain(`<a href="/share/${h.token}/items/${h.items.dune.id}" class="yr-name">Dune</a>`);
    expect(page.body).not.toMatch(/href="\/(items|libraries|tags|login|account|year-in-review)\b/);
    // outside the link: no title, author, tag, rating or page of theirs
    expect(page.body).not.toMatch(/Outside book|Other Author|secret-tag|Outside game|5,?000/);
    // the book not owned is named on the year page; its own share page still claims no read — that rule is untouched
    const notOwned = (await get(`/share/${h.token}/items/${h.items.library.id}`)).body;
    expect(notOwned).toContain('Not owned');
    expect(notOwned).not.toMatch(/<dt>Read<\/dt>|progress-track/);
    // nobody: no name, no username, no "You", no goal — the goals switch is off
    expect(page.body).not.toMatch(/Asha of the Hill|Mira|A member|ashalogin|ravilogin|miralogin|\bYou\b|Household|of 24|Reading goals|PRIVATE-/);
    // no day of anything, and no fastest read: a month's count is the nearest it comes to a date
    expect(page.body).not.toMatch(/\d{4}-\d{2}-\d{2}|Fastest|in a day|\bdays\b|date unknown/);
    // the years it has anything for, as links; this one marked
    expect(page.body).toContain(`<a href="/share/${h.token}/year/${LAST}" aria-current="page">${LAST}</a>`);
    expect(page.body).toContain(`<a href="/share/${h.token}/year/${THIS}">${THIS}</a>`);
    expect(page.body).toContain(`<a href="/share/${h.token}/year/${OLD}">${OLD}</a>`);
    expect(page.body).toContain(`<a href="/share/${h.token}">← back to Our fiction</a>`);
  });

  it('previews where it is pasted as the year and how many books, with no picture', async () => {
    const h = await household();
    await on();
    const page = (await get(`/share/${h.token}/year/${LAST}`)).body;
    expect(page).toContain(`<meta property="og:title" content="Our ${LAST} in books — 5 finished"/>`);
    expect(page).toContain('<meta property="og:description" content="Our fiction · Shared read-only from a Nalanda home library"/>');
    expect(page).toContain(`<meta property="og:url" content="${ORIGIN}/share/${h.token}/year/${LAST}"/>`);
    expect(page).not.toContain('og:image');
    expect(page).toContain(`<title>${LAST} · Year in review · Our fiction</title>`);
    // a year of plays without reading says so instead
    const games = newShareToken();
    await createShare(env.DB, { token: games, name: 'Games', libraryId: h.shelf.id, mediaType: 'boardgame' });
    const played = (await get(`/share/${games}/year/${LAST}`)).body;
    expect(played).toContain(`<meta property="og:title" content="Our ${LAST} in records and games"/>`);
    expect(text(played)).toContain(`No book finished with a date in ${LAST}.`);
    expect(text(played)).toContain('Catan 3 times');
  });

  it('this year, worked out as the test runs: the bare address shows the newest year the link has anything for', async () => {
    const h = await household({ thisYear: true });
    await on();
    const bare = await get(`/share/${h.token}/year`);
    expect(bare.status).toBe(200);
    expect(bare.body).toContain(`<title>${THIS} · Year in review · Our fiction</title>`);
    expect(text(bare.body)).toContain('1 Book finished');
    expect(text(bare.body)).toContain('January 1 50');
    expect(bare.body).toContain(`<meta property="og:title" content="Our ${THIS} in books — 1 finished"/>`);
    expect(bare.body).toContain(`<meta property="og:url" content="${ORIGIN}/share/${h.token}/year/${THIS}"/>`);
    expect((await get(`/share/${h.token}/year/${THIS}`)).body).toBe(bare.body);
    expect(await shareYears(env.DB, h.share.libraryId, shareFilters(h.share))).toEqual([THIS, LAST, OLD]);
  });

  it('on 1 January, before anything is finished or played: last year’s page, a picker without the new year, and no page for it', async () => {
    // exactly the household as the new year finds it: nothing dated in this year at all
    const h = await household({ thisYear: false });
    await on();
    expect(await shareYears(env.DB, h.share.libraryId, shareFilters(h.share))).toEqual([LAST, OLD]);
    const listing = await get(`/share/${h.token}`);
    expect(listing.body).toContain(`<a href="/share/${h.token}/year">Year in review</a>`);
    const bare = await get(`/share/${h.token}/year`);
    expect(bare.status).toBe(200); // the listing's link never breaks
    expect(bare.body).toContain(`<title>${LAST} · Year in review · Our fiction</title>`);
    expect(bare.body).not.toContain(`/year/${THIS}"`); // the picker offers only years with something inside the link
    const unknown = await get(`/share/${h.token}/no-such-page`);
    for (const year of [THIS, THIS + 1, LAST - 1, 999, 10000, 'abcd', `${LAST}x`, `0${LAST}`]) {
      const res = await get(`/share/${h.token}/year/${year}`);
      expect(res.status, String(year)).toBe(404);
      expect(res.body, String(year)).toBe(unknown.body);
    }
    // and the first finish of the new year makes its page, at the next render
    const first = await createItem(env.DB, { libraryId: h.shelf.id, mediaType: 'book', details: '{}', title: 'First of the year' });
    await finished(first.id, h.mira, `${THIS}-01-01`);
    clearSharePageCache();
    expect((await get(`/share/${h.token}/year/${THIS}`)).status).toBe(200);
    expect((await get(`/share/${h.token}/year`)).body).toContain(`<title>${THIS} · Year in review · Our fiction</title>`);
  });

  it('a link with nothing dated inside it still has the page its listing links to, saying so', async () => {
    const shelf = await createLibrary(env.DB, 'Empty');
    await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', details: '{}', title: 'Unread' });
    const token = newShareToken();
    await createShare(env.DB, { token, name: 'Unread things', libraryId: shelf.id });
    await on();
    const bare = await get(`/share/${token}/year`);
    expect(bare.status).toBe(200);
    expect(bare.body).toContain('Nothing to show yet');
    expect(bare.body).not.toContain('og:title'); // nothing to preview
    expect((await get(`/share/${token}/year/${LAST}`)).status).toBe(404);
  });

  it('counts exactly as the app’s own Year in review counts the household, when the link holds everything it counted', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Everything');
    for (let i = 1; i <= 9; i++) {
      // every third one a book the household doesn't own: the app counts it, and so does the link
      const item = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', details: '{}', title: `Book ${i}`, creators: i % 2 ? 'Odd Author, Co Author' : 'Le Guin, Ursula K.', length: i === 4 ? null : i * 100, copies: i % 3 ? 1 : 0 });
      await setItemTags(env.DB, item.id, [i % 3 ? 'threes' : 'others']);
      await finished(item.id, i % 2 ? asha : ravi, `${LAST}-${String(i).padStart(2, '0')}-15`);
      if (i > 6) await finished(item.id, ravi, `${LAST}-12-0${i - 6}`);
      await rate(item.id, i % 2 ? asha : ravi, i);
    }
    const game = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'boardgame', details: '{}', title: 'A game' });
    await logPlay(env.DB, game.id, `${LAST}-06-01`, asha.id);
    const share = await createShare(env.DB, { token: newShareToken(), name: 'All', libraryId: shelf.id });
    const app = await yearInReview(env.DB, asha.id, LAST);
    const link = await shareYear(env.DB, share.libraryId, shareFilters(share), LAST, { goals: false });
    expect(link.stats).toEqual({ ...app.household, fastest: null }); // one counter: only the fastest read is never asked for
    expect(link.plays).toEqual(app.plays);
    expect(link.years).toEqual(app.years);
    expect(app.household.books).toBe(12);
    // and a tag's link counts only the tag's books, by the same statements
    const tagged = await createShare(env.DB, { token: newShareToken(), name: 'Others', libraryId: null, tag: 'others' });
    const slice = await shareYear(env.DB, tagged.libraryId, shareFilters(tagged), LAST, { goals: false });
    expect(slice.stats.books).toBe(4); // books 3, 6 and 9, the last finished twice — none of them owned
    expect(slice.plays.boardgame.plays).toBe(0);
    // and a link captured as owned-only counts only what the household owns: the link's filters decide, not the page
    const ownedOnly = await createShare(env.DB, { token: newShareToken(), name: 'Owned', libraryId: shelf.id, owned: true });
    const kept = await shareYear(env.DB, ownedOnly.libraryId, shareFilters(ownedOnly), LAST, { goals: false });
    expect(kept.stats.books).toBe(8); // twelve finishes, less the four of books 3, 6 and 9
    expect(kept.stats.topRated.map((b) => b.title)).not.toContain('Book 9');
  });

  it('costs two D1 calls a year’s page, three at the bare address', async () => {
    const h = await household();
    await on({ namesOnShares: true, goalsOnShares: true });
    for (const [path, calls] of [[`year/${LAST}`, 2], ['year', 3]] as const) {
      clearSharePageCache();
      const budget = { left: 1000 };
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`${ORIGIN}/share/${h.token}/${path}`), { ...env, DB: budgeted(env.DB, budget) } as Bindings, ctx);
      expect(res.status, path).toBe(200);
      await res.text();
      await waitOnExecutionContext(ctx);
      expect(1000 - budget.left, path).toBe(calls);
    }
  });

  it('answers a year the link doesn’t have without counting anything, once it knows the link’s years — the same 404', async () => {
    const h = await household({ thisYear: false });
    await on({ namesOnShares: true, goalsOnShares: true });
    const fetchCounting = async (path: string) => {
      const budget = { left: 1000 };
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`${ORIGIN}/share/${h.token}/${path}`), { ...env, DB: budgeted(env.DB, budget) } as Bindings, ctx);
      const body = await res.text();
      await waitOnExecutionContext(ctx);
      return { status: res.status, body, calls: 1000 - budget.left };
    };
    const unknown = await fetchCounting('no-such-page'); // one call: the household's language, for the page
    expect(unknown.status).toBe(404);
    // the first year asked for learns the link's years with its count; every other year after it is the link's row alone
    expect((await fetchCounting(`year/${THIS + 1}`)).calls).toBe(2);
    for (const year of [THIS, THIS + 2, 1001, 9998, LAST - 1]) {
      const res = await fetchCounting(`year/${year}`);
      expect(res.status, String(year)).toBe(404);
      expect(res.body, String(year)).toBe(unknown.body);
      expect(res.calls, String(year)).toBe(1);
    }
    // a year it has is still counted and shown — and the bare address needs no list of its own now
    expect(await fetchCounting(`year/${OLD}`)).toMatchObject({ status: 200, calls: 2 });
    expect(await fetchCounting('year')).toMatchObject({ status: 200, calls: 2 });
    // a signed-in change empties what was learnt, with the pages: the new year's first finish has its page at once
    const first = await createItem(env.DB, { libraryId: h.shelf.id, mediaType: 'book', details: '{}', title: 'First of the year' });
    await finished(first.id, h.mira, `${THIS}-01-01`);
    expect((await fetchCounting(`year/${THIS}`)).status).toBe(404); // not yet: this isolate still has the old list
    clearSharePageCache(); // the hook every signed-in mutation calls (src/index.ts)
    expect((await fetchCounting(`year/${THIS}`)).status).toBe(200);
  });

  it('is in the household’s language, its own strings only', async () => {
    const h = await household();
    await on({ language: 'ta' } as never);
    const page = (await get(`/share/${h.token}/year/${LAST}`)).body;
    expect(page).toContain('<html lang="ta">');
    expect(page).toContain('ஆண்டுக் கண்ணோட்டம்');
    expect(page).toContain('பிப்ரவரி');
    expect(page).toContain('Jane Austen');
  });
});

describe('reading goals on the year pages', () => {
  it('appear only with goals, names and the year pages all on — by display name, counted as the app counts, never for a member without one', async () => {
    const h = await household();
    const page = async () => {
      clearSharePageCache();
      return (await get(`/share/${h.token}/year/${LAST}`)).body;
    };
    await on({ goalsOnShares: true, namesOnShares: false });
    expect(await page()).not.toMatch(/Reading goals|of 24|1 of 5\b|of 13|Asha of the Hill|Mira/); // names off: no goals at all
    await on({ goalsOnShares: false, namesOnShares: true });
    expect(await page()).not.toMatch(/Reading goals|of 24|1 of 5\b|of 13|Asha of the Hill|Mira/); // goals off
    await on({ goalsOnShares: true, namesOnShares: true });
    const said = text(await page());
    // Asha's goal counts her whole year — Dune, Emma, the library book and the other shelf's — not the link's three
    expect(said).toContain('Asha of the Hill 4 of 24');
    expect(said).toContain('Mira 1 of 5');
    expect(said).toContain(`A goal counts every book its reader finished in ${LAST} — not only the books on this link.`);
    // Ravi set one too, and has no display name: not "A member", not his target, not his login
    expect(said).not.toMatch(/of 13|A member|ravilogin|ashalogin|miralogin/);
    // the count is the app's own for that member
    expect(await (await as(h.asha, '/goals')).text()).toMatch(new RegExp(`4[\\s\\S]{0,200}24|24[\\s\\S]{0,200}4`));
    // only that year's goals; another year's page has none
    expect(text((await get(`/share/${h.token}/year/${OLD}`)).body)).not.toContain('Reading goals');
    // the figures above the goals are still the link's alone
    expect(said).toContain('5 Books finished');
  });

  it('follow a rename, a member’s removal and the switch at the next render, and never join a link that can’t hold books', async () => {
    const h = await household();
    await on({ goalsOnShares: true, namesOnShares: true });
    const page = async (token = h.token) => {
      clearSharePageCache();
      return text((await get(`/share/${token}/year/${LAST}`)).body);
    };
    expect(await page()).toContain('Mira 1 of 5');
    await setDisplayName(env.DB, h.mira.id, 'Mira B.');
    expect(await page()).toContain('Mira B. 1 of 5');
    await setDisplayName(env.DB, h.mira.id, null); // no display name any more: gone, not "A member"
    expect(await page()).not.toMatch(/1 of 5\b|Mira|A member/);
    await setDisplayName(env.DB, h.ravi.id, 'Ravi');
    expect(await page()).toContain('Ravi 1 of 13'); // and one who gains a name appears
    await deleteUser(env.DB, h.ravi.id);
    expect(await page()).not.toMatch(/Ravi|of 13/);
    expect(await page()).toContain('Asha of the Hill 4 of 24');
    // a link of games alone: its year has plays, and no reading goals
    const games = newShareToken();
    await createShare(env.DB, { token: games, name: 'Games', libraryId: h.shelf.id, mediaType: 'boardgame' });
    const gamesPage = await page(games);
    expect(gamesPage).toContain('Catan 3 times');
    expect(gamesPage).not.toMatch(/Reading goals|of 24|Asha of the Hill/);
    await updateSiteSettings(env.DB, { goalsOnShares: false });
    expect(await page()).not.toMatch(/Reading goals|of 24|Asha of the Hill/);
  });
});

describe('the switches', () => {
  it('are an admin’s, on Shared links; the goals switch is greyed out while names are off', async () => {
    const h = await household();
    await updateSiteSettings(env.DB, { namesOnShares: false });
    expect((await get(`/share/${h.token}/year`)).status).toBe(404);
    expect((await get(`/share/${h.token}`)).cache).toBe('miss');
    for (const body of [{ setting: 'year', yearOnShares: 'on' }, { setting: 'goals', goalsOnShares: 'on' }] as Array<Record<string, string>>) {
      expect((await as(h.ravi, '/shares/settings', { body })).status).toBe(403);
    }
    expect(await getSiteSettings(env.DB)).toMatchObject({ yearOnShares: false, goalsOnShares: false });
    const settings = (await (await as(h.asha, '/shares')).text()).replace(/\s+/g, ' ');
    expect(settings).toContain('name="yearOnShares" value="on"/>');
    expect(settings).toContain('how many books were finished in each month');
    expect(settings).toContain('name="goalsOnShares" value="on" disabled=""/>');
    expect(settings).toContain('Takes effect only while names are on for share pages');
    expect(settings).toContain('This is the one figure not limited to the link:');
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'year', yearOnShares: 'on' } })).status).toBe(302);
    expect(await getSiteSettings(env.DB)).toMatchObject({ yearOnShares: true, goalsOnShares: false, namesOnShares: false, reviewsOnShares: false, nowOnShares: false });
    const listing = await get(`/share/${h.token}`);
    expect(listing.cache).toBe('miss'); // the POST emptied this isolate's cache, as the progress and names switches do
    expect(listing.body).toContain(`href="/share/${h.token}/year"`);
    expect((await get(`/share/${h.token}/year`)).status).toBe(200);
    // goals: saved by its own form, and shown once names are on
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'goals', goalsOnShares: 'on' } })).status).toBe(302);
    expect(await getSiteSettings(env.DB)).toMatchObject({ yearOnShares: true, goalsOnShares: true, namesOnShares: false });
    expect((await get(`/share/${h.token}/year/${LAST}`)).body).not.toContain('of 24');
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'names', namesOnShares: 'on' } })).status).toBe(302);
    expect(text((await get(`/share/${h.token}/year/${LAST}`)).body)).toContain('Asha of the Hill 4 of 24');
    expect((await (await as(h.asha, '/shares')).text()).replace(/\s+/g, ' ')).toContain('name="goalsOnShares" value="on" checked=""/>');
    // the year pages off: gone at once, goals with them
    expect((await as(h.asha, '/shares/settings', { body: { setting: 'year' } })).status).toBe(302);
    expect((await get(`/share/${h.token}/year/${LAST}`)).status).toBe(404);
    expect((await get(`/share/${h.token}`)).body).not.toContain('/year');
  });
});
