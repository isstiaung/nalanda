// The privacy invariants as one test (docs/privacy.md): a household whose every private field holds a sentinel no
// real page would print, then every byte served outside the app — share pages, their item pages and feeds, a gift
// list, the connection endpoints — searched for each one. A new private column, or a new public surface, joins here.
// The pages a share link has only by a switch of their own (§16 #113) are checked both ways: off, what they would
// publish is as forbidden as the rest; on, each carries what its switch is for and nothing else.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConnectionView } from '../src/db/federation';
import {
  addPastRead,
  addProgress,
  addPurchaseLink,
  addQuote,
  borrowIfNotOwned,
  createCustomField,
  createItem,
  createKosyncDevice,
  createLibrary,
  createLoan,
  createShare,
  listCustomFields,
  logPlay,
  saveView,
  setDisplayName,
  setGoal,
  setItemTags,
  setWant,
  startRead,
  updateSiteSettings,
} from '../src/db/queries';
import type { Bindings } from '../src/env';
import { clearSharedViewsCache } from '../src/federation/routes';
import { hashSyncKey, md5Hex } from '../src/lib/kosync';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import app from '../src/index';
import { connectPeer, instanceA, makeKeys, makePeer, setUpA } from './federation-helpers';
import { actor, as, html, member } from './member-helpers';

/** What must never leave the app, on any surface, with every switch on. */
const NEVER = {
  notes: 'CANARY-NOTES',
  location: 'CANARY-LOCATION',
  price: /7[,.\s]?654[,.\s]?321|76[,.\s]?543/, // 76,543.21 in any grouping, or its minor units
  copies: '987654',
  borrower: 'CANARY-BORROWER',
  borrowerContact: 'CANARY-CONTACT',
  loanNote: 'CANARY-LOANNOTE',
  loanDue: '2031-07-19',
  lender: 'CANARY-LENDER',
  lenderNote: 'CANARY-LENDNOTE',
  usernameAdmin: 'canaryadminlogin',
  usernameMember: 'canarymemberlogin',
  namelessGoal: /\b3[,.\s]?838\b/, // the goal of a member with no display name (§16 #115): not even with every switch on
  otherReadBegan: '2011-02-03', // a read that isn't the household's summary: its dates are nobody's business
  otherReadEnded: '2011-03-04',
  playedOn: '2017-05-06',
  guestPlayer: 'CANARY-GUESTPLAYER', // who sat down to a game, and who won (§16 #108): a guest typed by hand
  playersKey: /"(players|winners|won|guest)"\s*:|play-players|play-tally|Former member/,
  privateQuote: 'CANARY-QUOTE-PRIVATE',
  quoteNote: 'CANARY-QUOTENOTE',
  privateField: 'CanaryPrivateField',
  privateFieldValue: 'CANARY-CUSTOM-PRIVATE',
  // a CSV column nobody recognises (§16 #119): once it went into details, which share pages publish whole
  importedColumn: 'CanaryImportedColumn',
  importedValue: 'CANARY-IMPORTED-VALUE',
  savedView: 'CANARY-SAVEDVIEW',
  conditionKey: /media_?condition|sleeve_?condition/i,
  moneyKey: /purchase_?(price|currency)/i,
  // a review's other times (§16 #113): when its row was made and last touched, when its rating was given once it has
  // words, and the time of day of anything — a switch publishes the day its words were written and nothing else
  // (each date as a page writes it and as an RSS feed does)
  reviewMade: /2014-06-07|0?7 Jun 2014/,
  reviewTouched: /2015-08-09|0?9 Aug 2015/,
  reviewRated: /2016-10-11|11 Oct 2016/,
  reviewTimes: /01:02:03|04:05:06|07:08:09|14:15:16/,
  // a member's KOReader (§16 #116): what they called it, its sync username, the files it reported and what it is
  kosyncDevice: 'CANARY-KOBO',
  kosyncUsername: 'canarysyncname',
  kosyncDocument: 'CANARYDOCUMENTHASH',
  kosyncModel: 'CANARY-READER-MODEL',
} as const;

/** The password of the canary KOReader device: its MD5 is what the device sends. */
const KOSYNC_PASSWORD = 'canary-kosync-password';

/**
 * Published only by a switch of its own, off for every instance until an admin says so (§16 #113): with the switch
 * off it is as forbidden as anything in NEVER, on every page and feed; with it on it appears on that switch's own
 * pages and nowhere else.
 */
const BY_SWITCH = {
  reviewDay: /2018-02-13|13 Feb 2018/, // the day a review's words were written: the Ratings and reviews page and its feeds
  goalTarget: /\b4[,.\s]?747\b/, // (whole numbers: a share token is hex, and may hold the digits) a member's reading goal, in any grouping: the Year in review page of its year (§16 #115)
} as const;
/** The pages each switch adds under a share link, and what each alone may carry of BY_SWITCH. */
const SWITCH_PAGES: Array<{ path: RegExp; may: Array<keyof typeof BY_SWITCH> }> = [
  { path: /\/reviews(\.atom|\.rss)?$/, may: ['reviewDay'] },
  { path: /\/now$/, may: [] }, // what it publishes is that a book is being read, and an order of plays: no sentinel of its own
  { path: /\/year(\/\d{4})?$/, may: ['goalTarget'] }, // and the months finishes fell in, as counts: no sentinel either
];
/** The year the household's summary read ended in, where its goal is set so a year page has both. */
const GOAL_YEAR = 2019;
/** Their paths under a token: each a 404 with its switch off, and on a gift list always. */
const SWITCHED = ['reviews', 'reviews.atom', 'reviews.rss', 'now', 'year', `year/${GOAL_YEAR}`];

/** The admin's display name: on a share page only while names are on for share pages (§16 #45, #113–#115). */
const DISPLAY_NAME = 'Asha of the Hill';

/** Never on a share page or its feeds — though a connection may hold them. */
const NEVER_ON_SHARES = {
  summaryReadBegan: '2019-03-17',
  summaryReadEnded: '2019-04-23',
  openReadBegan: '2023-06-07', // when the read still going on was started: not even the Reading now page says (§16 #114)
} as const;

/** Never to a connection or on a shelf's share page — a gift list alone publishes a purchase link. */
const LINK = 'CANARY-SHOPLINK';
/** Never to a connection: a custom field reaches a share's item page only, and only by its own switch. */
const SHARED_FIELD = { name: 'CanarySharedField', value: 'CANARY-CUSTOM-SHARED' };

const misses = (body: string, never: Record<string, string | RegExp>) =>
  Object.entries(never)
    .filter(([, v]) => (typeof v === 'string' ? body.includes(v) : v.test(body)))
    .map(([k]) => k);

async function household(opts: { extras: boolean; names?: boolean } = { extras: true }) {
  const asha = await member(NEVER.usernameAdmin, 'admin');
  const ravi = await member(NEVER.usernameMember);
  await setDisplayName(env.DB, asha.id, DISPLAY_NAME);
  const shelf = await createLibrary(env.DB, 'Fiction');
  expect(await createCustomField(env.DB, { name: NEVER.privateField, kind: 'text', onShares: false })).toBe('created');
  expect(await createCustomField(env.DB, { name: SHARED_FIELD.name, kind: 'text', onShares: true })).toBe('created');
  const fields = await listCustomFields(env.DB);
  const custom = JSON.stringify({
    [fields.find((f) => f.name === NEVER.privateField)!.id]: NEVER.privateFieldValue,
    [fields.find((f) => f.name === SHARED_FIELD.name)!.id]: SHARED_FIELD.value,
  });
  const secret = { notes: NEVER.notes, location: NEVER.location, purchasePrice: 7654321, purchaseCurrency: 'INR', custom, addedBy: asha.id };

  // a book: read by both, reviewed, quoted, lent out, being read again now
  const book = await createItem(env.DB, {
    ...secret, libraryId: shelf.id, mediaType: 'book', title: 'Canary Book', creators: 'A. Writer', length: 300, copies: 987654,
    status: 'completed', beganOn: NEVER_ON_SHARES.summaryReadBegan, completedOn: NEVER_ON_SHARES.summaryReadEnded, rating: 8, review: 'A public review.',
  });
  await addPastRead(env.DB, book.id, { status: 'completed', beganOn: NEVER.otherReadBegan, endedOn: NEVER.otherReadEnded }, ravi.id);
  // the admin's review of it, with every time a review row holds: only the day of `reviewed_at` is ever published
  await env.DB.prepare(
    `UPDATE reviews SET created_at = '2014-06-07 01:02:03', updated_at = '2015-08-09 04:05:06',
       rated_at = '2016-10-11 07:08:09', reviewed_at = '2018-02-13 14:15:16' WHERE item_id = ?1`,
  )
    .bind(book.id)
    .run();
  await startRead(env.DB, book.id, NEVER_ON_SHARES.openReadBegan, ravi.id);
  await addProgress(env.DB, book.id, 40, ravi.id);
  await addQuote(env.DB, book.id, asha.id, { text: NEVER.privateQuote, page: '12', note: NEVER.quoteNote, shared: false });
  await addQuote(env.DB, book.id, asha.id, { text: 'A quote the household shares.', page: '13', note: NEVER.quoteNote, shared: true });
  await createLoan(env.DB, { itemId: book.id, borrower: NEVER.borrower, contact: NEVER.borrowerContact, dueOn: NEVER.loanDue, note: NEVER.loanNote });

  // a record: graded, played
  const record = await createItem(env.DB, {
    ...secret, libraryId: shelf.id, mediaType: 'vinyl', title: 'Canary Record', creators: 'A. Band', mediaCondition: 'G+', sleeveCondition: 'No Cover',
  });
  await logPlay(env.DB, record.id, NEVER.playedOn, ravi.id);
  await logPlay(env.DB, record.id, NEVER.playedOn, asha.id);

  // a game: played
  const game = await createItem(env.DB, { ...secret, libraryId: shelf.id, mediaType: 'boardgame', title: 'Canary Game' });
  // …by both members and a guest, one of each a winner: usernames and the guest's name are in NEVER, and the
  // admin's display name must not ride along with a play either (the game has no review to sign)
  await logPlay(env.DB, game.id, NEVER.playedOn, asha.id, [
    { userId: asha.id, name: null, won: true },
    { userId: ravi.id, name: null, won: false },
    { userId: null, name: NEVER.guestPlayer, won: true },
  ]);

  // a book not owned: wanted by the admin, with a shop link, and borrowed from someone
  const wanted = await createItem(env.DB, { ...secret, libraryId: shelf.id, mediaType: 'book', title: 'Canary Wanted', copies: 0 });
  await setWant(env.DB, wanted.id, asha.id, true);
  await addPurchaseLink(env.DB, wanted.id, { label: 'A shop', url: `https://shop.example/${LINK}` });
  const borrowed = await createItem(env.DB, { ...secret, libraryId: shelf.id, mediaType: 'book', title: 'Canary Borrowed', copies: 0 });
  // …and being read all the same, with a page recorded: Reading now lists it, Not owned, and never its page
  await startRead(env.DB, borrowed.id, NEVER_ON_SHARES.openReadBegan, asha.id);
  await addProgress(env.DB, borrowed.id, 66, asha.id);
  expect(
    await borrowIfNotOwned(env.DB, { itemId: borrowed.id, lender: NEVER.lender, borrowedOn: '2026-01-02', contact: NEVER.borrowerContact, dueOn: NEVER.loanDue, note: NEVER.lenderNote }),
  ).toBe(true);

  // a book from a CSV with a column nobody recognises: it becomes a private custom field, never details (§16 #119)
  const imported = await as(asha, '/api/import', {
    json: { libraryId: shelf.id, rows: [{ Title: 'Canary Imported', Creators: 'A. Writer', [NEVER.importedColumn]: NEVER.importedValue, Ensemble: 'A public fact' }] },
  });
  expect(await imported.json()).toMatchObject({ inserted: 1, unknown: { created: [NEVER.importedColumn] } });
  const importedBook = (await env.DB.prepare("SELECT * FROM items WHERE title = 'Canary Imported'").first<{ id: number; custom: string; details: string }>())!;
  expect(importedBook.custom).toContain(NEVER.importedValue);
  expect(importedBook.details).not.toContain('CANARY');

  // a KOReader device of the member's, and a book it reported, linked to the book being read
  expect(await createKosyncDevice(env.DB, { id: ravi.id, sessionKey: ravi.sessionKey }, NEVER.kosyncDevice, NEVER.kosyncUsername, await hashSyncKey(await md5Hex(KOSYNC_PASSWORD)))).not.toBeNull();
  await env.DB.prepare(
    "INSERT INTO kosync_documents (user_id, session_key, document, item_id, progress, percentage, device, synced_at) VALUES (?1, ?2, ?3, ?4, '/body/p[9]', 0.42, ?5, 1000)",
  ).bind(ravi.id, ravi.sessionKey, NEVER.kosyncDocument, book.id, NEVER.kosyncModel).run();

  await saveView(env.DB, { libraryId: shelf.id, name: NEVER.savedView, params: `q=${NEVER.location}`, createdBy: asha.id });
  await setGoal(env.DB, asha.id, GOAL_YEAR, 4747, actor(asha));
  await setGoal(env.DB, ravi.id, GOAL_YEAR, 3838, actor(ravi)); // no display name: his goal is never published at all
  // every switch on: the most a household can publish — but for the pages that are each a switch of their own
  // (§16 #113), which a test asks for or leaves off, as every instance has them until an admin says otherwise
  await updateSiteSettings(env.DB, {
    progressOnShares: true, progressToConnections: true, namesOnShares: opts.names ?? true, namesToConnections: true, goalsToConnections: true,
    reviewsOnShares: opts.extras, nowOnShares: opts.extras, yearOnShares: opts.extras, goalsOnShares: opts.extras,
  });

  const shelfShare = await createShare(env.DB, { token: newShareToken(), name: 'Our fiction', libraryId: shelf.id });
  const giftShare = await createShare(env.DB, { token: newShareToken(), name: 'Wants', libraryId: null, wantUserId: asha.id });
  // a tag's link and the filterless one ("Shared"), over the same items: the book being read and the game carry the tag
  for (const tagged of [book, game, borrowed]) await setItemTags(env.DB, tagged.id, ['canary-tag']);
  const tagShare = await createShare(env.DB, { token: newShareToken(), name: 'Tagged', libraryId: null, tag: 'canary-tag' });
  const allShare = await createShare(env.DB, { token: newShareToken(), name: 'Everything', libraryId: null });
  return { asha, ravi, shelf, items: { book, record, game, wanted, borrowed, imported: importedBook }, shelfShare, giftShare, tagShare, allShare };
}

/** Every page under a share: the page itself, then whatever it links to under the same token, until nothing is new. */
async function crawl(token: string): Promise<Map<string, string>> {
  const pages = new Map<string, string>();
  const queue = [`/share/${token}`];
  while (queue.length && pages.size < 80) {
    const path = queue.shift()!;
    if (pages.has(path)) continue;
    const res = await as(null, path);
    const body = await res.text();
    pages.set(path, `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${body}`);
    for (const m of body.matchAll(/(?:href|src)="([^"]+)"/g)) {
      const href = m[1]!.replaceAll('&amp;', '&').replace(/^https?:\/\/[^/]+/, '');
      if (href.startsWith(`/share/${token}`) && !pages.has(href)) queue.push(href);
    }
  }
  return pages;
}

beforeEach(() => {
  clearSharePageCache();
  clearSharedViewsCache();
});
afterEach(() => vi.unstubAllGlobals());

describe('the canaries', () => {
  it('are really in the household: its own pages show them (so a clean page outside means something)', async () => {
    const h = await household();
    const own = (await Promise.all(Object.values(h.items).map((i) => html(h.asha, `/items/${i.id}`)))).join('\n') + (await html(h.asha, '/loans'));
    for (const seen of [NEVER.notes, NEVER.location, NEVER.borrower, NEVER.lender, NEVER.privateQuote, NEVER.privateFieldValue, NEVER.importedColumn, NEVER.importedValue, NEVER.guestPlayer, SHARED_FIELD.value, LINK]) {
      expect(own, seen).toContain(seen);
    }
    // the KOReader device and its book, on its member's Account page
    const account = await html(h.ravi, '/account');
    for (const seen of [NEVER.kosyncDevice, NEVER.kosyncUsername, NEVER.kosyncModel]) expect(account, seen).toContain(seen);
    expect(own).toMatch(NEVER.price);
  });

  it('never reach a shelf’s share page, its item pages or its feeds — nor, with their switches off, what the switched pages publish', async () => {
    const h = await household({ extras: false });
    const pages = await crawl(h.shelfShare.token);
    const paths = [...pages.keys()];
    // it went everywhere: the listing, each item's page, both feeds — and nowhere else, for there is nowhere else
    for (const i of Object.values(h.items)) expect(paths).toContain(`/share/${h.shelfShare.token}/items/${i.id}`);
    expect(paths.filter((p) => /feed\.(atom|rss)$/.test(p))).toHaveLength(2);
    expect(paths).toHaveLength(Object.values(h.items).length + 3);
    // the switched pages don't exist: each answers as an unknown path does, with the sentinels as absent as anywhere
    for (const extra of SWITCHED) {
      const res = await as(null, `/share/${h.shelfShare.token}/${extra}`);
      expect(res.status, extra).toBe(404);
      pages.set(`/share/${h.shelfShare.token}/${extra}`, await res.text());
    }
    const all = [...pages.values()].join('\n');
    for (const title of ['Canary Book', 'Canary Record', 'Canary Game', 'Canary Wanted', 'Canary Borrowed', 'Canary Imported', 'A public review.']) expect(all).toContain(title);
    expect(all).toContain('A public fact'); // the imported row's libib column did reach details, and the page: only the unknown one is held back
    // what a share page may show did show, so the whitelist was exercised rather than empty
    expect(all).toContain(SHARED_FIELD.value);
    expect(all).toContain('A quote the household shares.');

    for (const [path, body] of pages) {
      expect(misses(body, { ...NEVER, ...NEVER_ON_SHARES, ...BY_SWITCH, link: LINK }), path).toEqual([]);
      expect(body, path).not.toMatch(/href="\/(items|libraries|loans|account|search|login)\b/); // no way into the app
    }
    // the game's own page says how many times it was played and nothing of who: not even the display name names are on for
    const gamePage = pages.get(`/share/${h.shelfShare.token}/items/${h.items.game.id}`)!;
    expect(gamePage).toContain('<dt>Played</dt>');
    expect(gamePage).not.toContain('Asha of the Hill');
  });

  it('with every switched page on, each publishes only what its switch is for — and still nothing else', async () => {
    const h = await household({ extras: true });
    const pages = await crawl(h.shelfShare.token);
    const paths = [...pages.keys()];
    // the crawl found the new pages from the listing, as a visitor or a feed reader would
    for (const extra of SWITCHED) expect(paths).toContain(`/share/${h.shelfShare.token}/${extra}`);
    for (const i of Object.values(h.items)) expect(paths).toContain(`/share/${h.shelfShare.token}/items/${i.id}`);

    for (const [path, body] of pages) {
      // everything that was never to leave still doesn't — on the new pages as on the old
      expect(misses(body, { ...NEVER, ...NEVER_ON_SHARES, link: LINK }), path).toEqual([]);
      expect(body, path).not.toMatch(/href="\/(items|libraries|loans|account|search|login)\b/);
      // and what a switch publishes is on that switch's pages alone
      const may = SWITCH_PAGES.filter((s) => s.path.test(path)).flatMap((s) => s.may);
      const kept = Object.fromEntries(Object.entries(BY_SWITCH).filter(([k]) => !may.includes(k as keyof typeof BY_SWITCH)));
      expect(misses(body, kept), path).toEqual([]);
    }
    // the switch did publish what it is for, so the check above had something to find
    for (const extra of ['reviews', 'reviews.atom', 'reviews.rss']) {
      const body = pages.get(`/share/${h.shelfShare.token}/${extra}`)!;
      expect(body, extra).toMatch(BY_SWITCH.reviewDay);
      expect(body, extra).toContain('A public review.');
      expect(body, extra).toContain('Asha of the Hill'); // names are on: the display name went, so the username had its chance
    }
    // Reading now: the book being read, its reader — without a display name, "A member" — and their page, since
    // progress and names are on; the book the household doesn't own, its reader named, badged Not owned and with no
    // page (its own share page shows none); then the record and the game in the order played. No date of any of it,
    // nobody at a play.
    const now = pages.get(`/share/${h.shelfShare.token}/now`)!;
    expect(now).toMatch(/Canary Book[\s\S]*A member[\s\S]*p\. 40[\s\S]*Recently played/);
    expect(now.slice(now.indexOf('Recently played'))).toMatch(/Canary (Record|Game)[\s\S]*Canary (Record|Game)/);
    const reading = now.slice(0, now.indexOf('Recently played'));
    expect(reading).toMatch(/Canary Borrowed[\s\S]*Not owned[\s\S]*Asha of the Hill/);
    expect(reading).not.toMatch(/p\. 66|22%/);
    expect(pages.get(`/share/${h.shelfShare.token}/items/${h.items.borrowed.id}`)).not.toMatch(/p\. 66|progress-track/);
    expect(now).not.toMatch(/Canary Wanted|\d{4}-\d{2}-\d{2}/);
    expect(now.slice(now.indexOf('Recently played'))).not.toContain('Asha of the Hill');
    // Year in review: a page for each year the link has something for — the summary read's, the other read's, the
    // plays' — each a count a month and never a day; the goal on its own year's page alone, by display name
    for (const year of [2019, 2011, 2017]) expect(paths).toContain(`/share/${h.shelfShare.token}/year/${year}`);
    const year = pages.get(`/share/${h.shelfShare.token}/year/${GOAL_YEAR}`)!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(year).toContain('1 Book finished');
    expect(year).toContain('April 1 300');
    expect(year).toMatch(/Asha of the Hill 1 of 4,747/);
    expect(year).not.toMatch(/A member|\d{4}-\d{2}-\d{2}/);
    expect(pages.get(`/share/${h.shelfShare.token}/year/2011`)).not.toMatch(BY_SWITCH.goalTarget);
  });

  it('with every switched page on and names off, no page or feed names anyone — on a shelf’s link, a tag’s and the filterless one', async () => {
    const h = await household({ extras: true, names: false });
    for (const share of [h.shelfShare, h.tagShare, h.allShare]) {
      clearSharePageCache();
      const pages = await crawl(share.token);
      const paths = [...pages.keys()];
      // every switched page and feed was reached, and the items
      for (const extra of SWITCHED.filter((x) => !x.startsWith('year/'))) expect(paths, share.name).toContain(`/share/${share.token}/${extra}`);
      expect(paths, share.name).toContain(`/share/${share.token}/year/${GOAL_YEAR}`);
      expect(paths, share.name).toContain(`/share/${share.token}/items/${h.items.book.id}`);
      for (const [path, body] of pages) {
        // no display name, no username — and so no goal, which is always signed (§16 #115)
        expect(misses(body, { ...NEVER, ...NEVER_ON_SHARES, displayName: DISPLAY_NAME, goalTarget: BY_SWITCH.goalTarget, link: LINK }), path).toEqual([]);
        expect(body, path).not.toContain('Reading goals');
        // and the switched pages are unsigned: not even "A member" stands in (a shared quote on an item's page is
        // signed so whatever the switch says, §16 #77 — it names nobody)
        if (SWITCH_PAGES.some((x) => x.path.test(path))) expect(body, path).not.toMatch(/A member|class="reviewer"/);
      }
      // what the switches publish without names did publish, unsigned, so the check above had pages to look at
      const reviews = pages.get(`/share/${share.token}/reviews`)!;
      expect(reviews, share.name).toContain('A public review.');
      expect(reviews, share.name).toMatch(BY_SWITCH.reviewDay);
      expect(pages.get(`/share/${share.token}/reviews.atom`), share.name).toContain('A public review.');
      expect(pages.get(`/share/${share.token}/now`), share.name).toMatch(/Canary Book[\s\S]*p\. 40/);
      expect(pages.get(`/share/${share.token}/year/${GOAL_YEAR}`)!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), share.name).toContain('1 Book finished');
    }
  });

  it('never reach a gift list — which shows the shop link and nothing else of the item’s', async () => {
    const h = await household();
    const pages = await crawl(h.giftShare.token);
    const all = [...pages.values()].join('\n');
    expect(all).toContain('Canary Wanted');
    expect(all).toContain(LINK); // the one place a purchase link is public
    expect(all).not.toContain('Canary Book'); // owned: not a want
    for (const [path, body] of pages) {
      expect(misses(body, { ...NEVER, ...NEVER_ON_SHARES, ...BY_SWITCH, sharedField: SHARED_FIELD.value, sharedFieldName: SHARED_FIELD.name }), path).toEqual([]);
    }
    // every switched page is on, and a gift list has none of them
    for (const extra of SWITCHED) {
      expect((await as(null, `/share/${h.giftShare.token}/${extra}`)).status, extra).toBe(404);
      expect([...pages.keys()].some((p) => p.endsWith(`/${extra}`)), extra).toBe(false);
    }
  });

  it('never reach a connection: its views, shelf, items, feed or outbox', async () => {
    const h = await household();
    const keys = await makeKeys();
    const a = instanceA({ ...env, FEDERATION_PRIVATE_KEY: keys.secret } as Bindings);
    await setUpA();
    const peer = await makePeer('Riverbank library');
    await connectPeer(peer);
    const view = await createConnectionView(env.DB, { name: 'All', libraryId: null, mediaType: null, status: null, owned: null });
    // something happening after the view exists, so the feed has more than its opening entries
    await addProgress(env.DB, h.items.book.id, 55, h.ravi.id);

    const served = new Map<string, string>();
    const paths = [
      '/federation/views',
      `/federation/shelf?view=${view.id}`,
      `/federation/shelf?view=${view.id}&page=1`,
      `/federation/feed?view=${view.id}&since=0`,
      '/federation/outbox?since=0',
      // asked for by name (§16 #129), owned or not
      ...['book', 'boardgame', 'vinyl'].flatMap((type) => ['Canary Book', 'Canary Record', 'Canary Game', 'Canary Wanted', 'Canary Imported'].map((title) => `/federation/find?${new URLSearchParams({ type, title })}`)),
      ...Object.values(h.items).map((i) => `/federation/item?view=${view.id}&id=${i.id}`),
    ];
    for (const path of paths) {
      const res = await a.signedGet(path, peer);
      expect(res.status, path).toBe(200);
      served.set(path, await res.text());
    }
    const all = [...served.values()].join('\n');
    for (const title of ['Canary Book', 'Canary Record', 'Canary Game', 'Canary Wanted', 'Canary Imported', 'A public review.']) expect(all).toContain(title);
    expect(all).toContain('Asha of the Hill'); // names are on: the display name went, so the username had its chance

    for (const [path, body] of served) {
      expect(misses(body, { ...NEVER, link: LINK, sharedField: SHARED_FIELD.value, sharedFieldName: SHARED_FIELD.name }), path).toEqual([]);
      expect(body, path).not.toMatch(/"(notes|location|copies|custom|addedBy|borrower|dueOn|username)"\s*:/);
    }
    // the game goes to a connection with no play on it at all — so no player, winner or name with one (§16 #54, #108)
    const gameServed = served.get(`/federation/item?view=${view.id}&id=${h.items.game.id}`)!;
    expect(gameServed).not.toMatch(/play|Asha of the Hill/i);
  });

  it('never reach a KOReader without its key: every /kosync answer to a wrong key or an unknown name is the same, and says nothing', async () => {
    const h = await household();
    const ask = async (method: string, path: string, user: string | null, key: string | null, body?: unknown) => {
      const headers: Record<string, string> = { accept: 'application/vnd.koreader.v1+json', 'content-type': 'application/json' };
      if (user !== null) headers['x-auth-user'] = user;
      if (key !== null) headers['x-auth-key'] = key;
      // each from an address of its own, so no answer is a throttle's
      headers['cf-connecting-ip'] = `198.51.100.${Math.floor(Math.random() * 250)}`;
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`http://nalanda.test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), env, ctx);
      await waitOnExecutionContext(ctx);
      return { status: res.status, body: `${[...res.headers].map(([k, v]) => `${k}: ${v}`).join('\n')}\n\n${await res.text()}` };
    };
    const wrong = await md5Hex('not the password');
    const paths: Array<[string, string, unknown?]> = [
      ['GET', '/kosync/users/auth'],
      ['GET', `/kosync/syncs/progress/${NEVER.kosyncDocument}`],
      ['PUT', '/kosync/syncs/progress', { document: NEVER.kosyncDocument, progress: 'x', percentage: 0.9, device: 'x' }],
    ];
    for (const [method, path, body] of paths) {
      const answers = [
        await ask(method, path, NEVER.kosyncUsername, wrong, body),
        await ask(method, path, 'nobodybythisname', wrong, body),
        await ask(method, path, NEVER.kosyncUsername, null, body),
        await ask(method, path, null, null, body),
        await ask(method, path, NEVER.usernameMember, await md5Hex(KOSYNC_PASSWORD), body), // the member's login is no sync username
      ];
      for (const a of answers) {
        expect(a.status, path).toBe(401);
        expect(misses(a.body, { ...NEVER, ...NEVER_ON_SHARES, ...BY_SWITCH, link: LINK }), path).toEqual([]);
        expect(a.body, path).not.toMatch(/Canary/);
      }
      expect(new Set(answers.map((a) => a.body.slice(a.body.indexOf('\n\n')))).size, path).toBe(1);
    }
    for (const path of ['/kosync/healthcheck', '/kosync/users/create', '/kosync/anything']) {
      const post = path.endsWith('create');
      const res = await ask(post ? 'POST' : 'GET', path, NEVER.kosyncUsername, wrong, post ? {} : undefined);
      expect(misses(res.body, { ...NEVER, ...NEVER_ON_SHARES, ...BY_SWITCH, link: LINK }), path).toEqual([]);
    }
    // and with the right key, the device gets back its own book's place and nothing else of the household's
    const own = await ask('GET', `/kosync/syncs/progress/${NEVER.kosyncDocument}`, NEVER.kosyncUsername, await md5Hex(KOSYNC_PASSWORD));
    expect(own.status).toBe(200);
    expect(own.body).toContain('/body/p[9]');
    expect(misses(own.body, { ...NEVER, ...NEVER_ON_SHARES, link: LINK })).toEqual(['kosyncDocument', 'kosyncModel']);
    expect(own.body).not.toMatch(/Canary Book|"(title|item|itemId|page|username)"\s*:/);
    void h;
  });

  it('never reach anyone signed out, anywhere else', async () => {
    const h = await household();
    for (const path of ['/', '/login', `/items/${h.items.book.id}`, `/libraries/${h.shelf.id}`, '/export.csv', '/loans', '/feed', '/now', '/api/items']) {
      const res = await as(null, path);
      const body = await res.text();
      expect(body, path).not.toContain('Canary');
      expect(misses(`${res.headers.get('location') ?? ''}\n${body}`, { ...NEVER, ...NEVER_ON_SHARES, ...BY_SWITCH, link: LINK }), path).toEqual([]);
    }
  });
});
