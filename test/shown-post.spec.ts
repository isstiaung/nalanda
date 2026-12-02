// ARCH.md §16 #120: a GET writes nothing. What four pages did as they were opened is a POST now — sent by
// public/shown.js once the page is visible, or by the form's own button without JavaScript. Held here: the
// Notifications and Feed pages mark nothing on a GET and exactly what they showed on the POST; the pull of
// connections' news starts from a POST and never from a page; and each POST is one D1 batch of writes.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSubscription, notify, storeEntries, unreadCounts, type NewRemoteActivity } from '../src/db/federation';
import { createItem, createLibrary, createShare, createUser } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { clearSharedViewsCache } from '../src/federation/routes';
import { createSessionToken, SESSION_COOKIE } from '../src/lib/auth';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import app from '../src/index';
import shownJs from '../public/shown.js?raw';
import { type Ran, watching, writes } from './d1-watch';
import { A, answerOutbound, connectPeer, instanceA, json, makeKeys, makePeer, setUpA, sqlAgo, type Keys, type Outbound, type Peer } from './federation-helpers';
import { shownForms } from './shown-helpers';

let keysA: Keys;
let bindings: Bindings;
let a: ReturnType<typeof instanceA>;
let peer: Peer;
let outbound: Outbound[];

beforeEach(async () => {
  keysA = await makeKeys();
  bindings = { ...env, FEDERATION_PRIVATE_KEY: keysA.secret } as Bindings;
  a = instanceA(bindings);
  clearSharedViewsCache();
  await setUpA();
  peer = await makePeer('Riverbank library');
  // the connected household has no news: every pull is answered, and seen
  outbound = answerOutbound(() => json({ view: 7, latest: 0, more: false, entries: [], messages: [] }));
});
afterEach(() => vi.unstubAllGlobals());

async function person(role: 'admin' | 'member' = 'member') {
  const user = await createUser(env.DB, { username: `${role}-${crypto.randomUUID().slice(0, 6)}`, passwordHash: 'pbkdf2$1$x$y', role, mustChangePassword: false });
  return { id: user.id, cookie: `${SESSION_COOKIE}=${await createSessionToken(env.SESSION_SECRET, user, Math.floor(Date.now() / 1000))}` };
}
type Person = Awaited<ReturnType<typeof person>>;

/** A POST as public/shown.js sends it (`json`), as the form's own button does, or from another site. */
async function post(path: string, who: Person, fields: Record<string, string>, how: 'json' | 'form' | 'cross-site' = 'json', onRan?: (s: Ran) => void) {
  const headers: Record<string, string> = { cookie: who.cookie, 'content-type': 'application/x-www-form-urlencoded' };
  if (how === 'cross-site') Object.assign(headers, { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site', accept: 'application/json' });
  else Object.assign(headers, { origin: A.url, 'sec-fetch-site': 'same-origin', ...(how === 'json' ? { accept: 'application/json' } : {}) });
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`${A.url}${path}`, { method: 'POST', headers, body: new URLSearchParams(fields).toString(), redirect: 'manual' }),
    onRan ? { ...bindings, DB: watching(env.DB, onRan) } : bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

const unreadOf = async (who: Person) => unreadCounts(env.DB, who.id);
const count = async (query: string) => (await env.DB.prepare(query).first<{ n: number }>())!.n;
const comment = (subject: string) => notify(env.DB, { kind: 'comment', householdName: peer.name, subject, href: '/items/1' });

describe('the Notifications page', () => {
  it('marks nothing seen on a GET: the page carries the newest it shows, and the POST marks up to that and no further', async () => {
    const me = await person();
    const other = await person();
    // one from long ago, never read and past its six months, then two new ones
    await env.DB.prepare("INSERT INTO notifications (kind, household_name, subject, href, at) VALUES ('comment', 'Old', 'Long ago', '/items/1', datetime('now', '-400 days'))").run();
    await comment('Piranesi');
    await comment('Kindred');
    const newest = await count("SELECT max(id) AS n FROM notifications WHERE subject = 'Kindred'");

    for (let i = 0; i < 2; i++) {
      const page = await (await a.get('/notifications', me.cookie)).text();
      expect(page.match(/class="unread"/g)).toHaveLength(3);
      expect(page).toContain('aria-label="3 unread"'); // the badge, still
      expect(shownForms(page)).toEqual([{ action: '/notifications/seen', fields: { upTo: String(newest) } }]);
      // without JavaScript, the same form's button
      expect(page).toMatch(/<noscript>.*<button type="submit" class="btn">Mark all as read<\/button><\/noscript>/s);
      expect(page).toContain('<script src="/shown.js" defer');
    }
    expect((await unreadOf(me)).notifications).toBe(3); // two GETs, nothing marked
    expect(await count("SELECT count(*) AS n FROM notifications WHERE subject = 'Long ago'")).toBe(1); // nor pruned

    // one lands after the page was rendered: the POST carries the page's mark, so it stays unread
    await comment('Dawn');
    const ran: Ran[] = [];
    const res = await post('/notifications/seen', me, { upTo: String(newest) }, 'json', (s) => ran.push(s));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      unread: {
        notifications: { count: 1, text: '1', label: '1 unread', mobile: '1 unread notifications' },
        feed: { count: 0, text: '0', label: '0 unread', mobile: '0 new in your feed' },
        total: { count: 1, text: '1' },
      },
    });
    expect((await unreadOf(me)).notifications).toBe(1);
    expect((await unreadOf(other)).notifications).toBe(3); // someone else's visit reads nothing for them
    expect(await count("SELECT count(*) AS n FROM notifications WHERE subject = 'Long ago'")).toBe(0); // the prune rode along
    // one D1 call wrote: the batch — the mark, the prune and the counts together
    const wrote = ran.filter((s) => writes(s.sql));
    expect(wrote.map((s) => s.via)).toEqual(['batch', 'batch']);
    expect(ran.filter((s) => s.via === 'statement' && writes(s.sql))).toEqual([]);

    // the next page shows the one that is new as new, and the two seen as seen
    const again = await (await a.get('/notifications', me.cookie)).text();
    expect(again.match(/class="unread"/g)).toHaveLength(1);
  });

  it('carries no form when nothing is unread, and never marks past the newest there is', async () => {
    const me = await person();
    await comment('Piranesi');
    expect((await post('/notifications/seen', me, { upTo: '999999999' })).status).toBe(200);
    expect((await unreadOf(me)).notifications).toBe(0);
    const page = await (await a.get('/notifications', me.cookie)).text();
    expect(shownForms(page)).toEqual([]);
    expect(page).not.toContain('/shown.js');
    await comment('Kindred'); // had the mark gone to 999999999, this would never show as unread
    expect((await unreadOf(me)).notifications).toBe(1);
  });

  it('in a quiet household, still carries the form while anything is past its six months — and the POST prunes it, marking nothing', async () => {
    const me = await person();
    await env.DB.prepare("INSERT INTO notifications (kind, household_name, subject, href, at) VALUES ('comment', 'Old', 'Long ago', '/items/1', datetime('now', '-200 days'))").run();
    await comment('Piranesi');
    expect((await post('/notifications/seen', me, { upTo: '999999999' })).status).toBe(200); // all read, the old one pruned
    expect(await count('SELECT count(*) AS n FROM notifications')).toBe(1);
    // nothing unread, nothing old: no form, as before
    expect(shownForms(await (await a.get('/notifications', me.cookie)).text())).toEqual([]);
    // one already read when it turns six months old — the household has been quiet since
    await env.DB.prepare("UPDATE notifications SET at = datetime('now', '-181 days')").run();
    const mark = await count('SELECT notifications_seen_id AS n FROM users WHERE id = ' + me.id);
    for (let i = 0; i < 2; i++) {
      const page = await (await a.get('/notifications', me.cookie)).text();
      expect(page).not.toContain('class="unread"');
      expect(shownForms(page)).toEqual([{ action: '/notifications/seen', fields: { upTo: String(mark) } }]);
      expect(page).toMatch(/<noscript>.*<button type="submit" class="btn">Clear out old notifications<\/button><\/noscript>/s);
    }
    expect(await count('SELECT count(*) AS n FROM notifications')).toBe(1); // a GET prunes nothing
    expect((await post('/notifications/seen', me, { upTo: String(mark) })).status).toBe(200);
    expect(await count('SELECT count(*) AS n FROM notifications')).toBe(0);
    expect(await count('SELECT notifications_seen_id AS n FROM users WHERE id = ' + me.id)).toBe(mark);
    expect(shownForms(await (await a.get('/notifications', me.cookie)).text())).toEqual([]);
  });

  it('without JavaScript the button’s POST comes back to the page; a POST from another site, a GET and a bad mark change nothing', async () => {
    const me = await person();
    await comment('Piranesi');
    const cross = await post('/notifications/seen', me, { upTo: '5' }, 'cross-site');
    expect(cross.status).toBe(403);
    expect((await a.get('/notifications/seen', me.cookie)).status).toBe(404);
    expect((await post('/notifications/seen', me, { upTo: 'all' })).status).toBe(400);
    expect((await post('/notifications/seen', me, {})).status).toBe(400);
    expect((await unreadOf(me)).notifications).toBe(1);

    const plain = await post('/notifications/seen', me, { upTo: '5' }, 'form');
    expect([plain.status, plain.headers.get('location')]).toEqual([303, '/notifications']);
    expect((await unreadOf(me)).notifications).toBe(0);
    // and there is no such page on an instance without connections
    const off = instanceA(env);
    expect((await off.postForm('/notifications/seen', { upTo: '5' }, me.cookie)).status).toBe(404);
  });
});

describe('the Feed page', () => {
  let subscriptionId: number;
  beforeEach(async () => {
    const connectionId = (await connectPeer(peer)).id;
    subscriptionId = (await createSubscription(env.DB, { connectionId, viewId: 7, viewName: 'Reading', intervalMinutes: 60, retentionDays: 90, maxEntries: 500 }))!.id;
  });
  const entry = (remoteId: number): NewRemoteActivity => {
    const item = JSON.stringify({
      id: remoteId, mediaType: 'book', title: `Book ${remoteId}`, creators: null, published: null, coverKey: null, rating: 8,
      review: null, reviewTruncated: false, inCollection: true, completedOn: null, stamp: '0123456789abcdef', progress: null,
    });
    return { remoteId, itemRemoteId: remoteId, itemStamp: '0123456789abcdef', kind: 'rated', publishedAt: sqlAgo(5), item, bytes: item.length };
  };

  it('marks nothing seen, clears no count and pulls nothing on a GET; the POST does all three, for what the page showed', async () => {
    const me = await person();
    await storeEntries(env.DB, subscriptionId, [entry(1), entry(2)]);
    await env.DB.prepare('UPDATE feed_subscriptions SET removed_unseen = 2').run();
    const head = await count('SELECT max(id) AS n FROM remote_activities');

    for (let i = 0; i < 2; i++) {
      const page = await (await a.get('/feed', me.cookie)).text();
      expect(page).toContain('Book 1');
      expect(page).toContain('2 entries were removed'); // said again on the second GET: the first did not take the count
      expect(shownForms(page)).toEqual([{ action: '/feed/seen', fields: { upTo: String(head), removed: '2' } }]);
      expect(page).toMatch(/<noscript>.*<button type="submit" class="btn">Mark all as read and check for new<\/button><\/noscript>/s);
    }
    expect((await unreadOf(me)).feed).toBe(2);
    expect(outbound).toEqual([]); // no household was asked for anything
    expect(await count('SELECT sum(removed_unseen) AS n FROM feed_subscriptions')).toBe(2);
    // an older page of the feed carries no form: only the first page is "the feed, seen"
    expect(shownForms(await (await a.get('/feed?before=2999-01-01%2000:00:00~1', me.cookie)).text())).toEqual([]);

    // an entry lands, and one more is removed, after the page was rendered
    await storeEntries(env.DB, subscriptionId, [entry(3)]);
    await env.DB.prepare('UPDATE feed_subscriptions SET removed_unseen = 3').run();
    const ran: Ran[] = [];
    const res = await post('/feed/seen', me, { upTo: String(head), removed: '2' }, 'json', (s) => ran.push(s));
    expect(res.status).toBe(200);
    expect(((await res.json()) as { unread: { feed: { count: number; mobile: string } } }).unread.feed).toMatchObject({ count: 1, mobile: '1 new in your feed' });
    expect((await unreadOf(me)).feed).toBe(1); // the one that landed since
    expect(await count('SELECT sum(removed_unseen) AS n FROM feed_subscriptions')).toBe(3); // not what the page said: told next time
    expect(outbound.length).toBeGreaterThan(0); // and the pull went out, after the mark
    // the mark and the cleared count were one batch; everything else that wrote was the pull's own
    const first = ran.findIndex((s) => writes(s.sql));
    expect(ran[first]).toMatchObject({ via: 'batch' });
    expect(ran[first]!.sql).toContain('UPDATE users SET feed_seen_id');
    expect(ran[first + 1]!.sql).toContain('UPDATE feed_subscriptions SET removed_unseen = 0');

    // the count the page shows is the count the POST clears
    await post('/feed/seen', me, { upTo: String(head + 1), removed: '3' });
    expect(await count('SELECT sum(removed_unseen) AS n FROM feed_subscriptions')).toBe(0);
    expect((await unreadOf(me)).feed).toBe(0);
    // never past the newest stored: an entry arriving later is still new
    await post('/feed/seen', me, { upTo: '999999999' });
    await storeEntries(env.DB, subscriptionId, [entry(4)]);
    expect((await unreadOf(me)).feed).toBe(1);
  });

  it('without JavaScript the button’s POST comes back to the Feed; another site’s POST and a GET do nothing', async () => {
    const me = await person();
    await storeEntries(env.DB, subscriptionId, [entry(1)]);
    expect((await post('/feed/seen', me, { upTo: '5' }, 'cross-site')).status).toBe(403);
    expect((await a.get('/feed/seen', me.cookie)).status).toBe(404);
    expect((await post('/feed/seen', me, { upTo: '-1' })).status).toBe(400);
    expect((await unreadOf(me)).feed).toBe(1);
    expect(outbound).toEqual([]);
    const plain = await post('/feed/seen', me, { upTo: '5' }, 'form');
    expect([plain.status, plain.headers.get('location')]).toEqual([303, '/feed']);
    expect((await unreadOf(me)).feed).toBe(0);
  });
});

describe('connections’ news', () => {
  it('is pulled by a POST the page asks for once shown — never by opening Loans, Borrowed or Recommended', async () => {
    const me = await person();
    await connectPeer(peer);
    for (const path of ['/loans', '/borrowed', '/recommendations'] as const) {
      const page = await (await a.get(path, me.cookie)).text();
      expect(shownForms(page), path).toEqual([{ action: '/feed/pull', fields: { back: path } }]);
      expect(page, path).toMatch(/<noscript>.*Check connected households for news<\/button><\/noscript>/s);
    }
    expect(outbound).toEqual([]);
    expect(await count('SELECT count(*) AS n FROM connections WHERE outbox_pulled_at IS NOT NULL')).toBe(0);

    const res = await post('/feed/pull', me, { back: '/loans' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ unread: { notifications: { count: 0 }, feed: { count: 0 } } });
    expect(outbound.map((o) => new URL(o.url).pathname)).toContain('/federation/outbox');
    expect(await count('SELECT count(*) AS n FROM connections WHERE outbox_pulled_at IS NOT NULL')).toBe(1);

    // without JavaScript: back to the page it was pressed on — one of those three, never an address a form made up
    for (const [back, to] of [['/borrowed', '/borrowed'], ['/recommendations', '/recommendations'], ['https://evil.example/', '/'], ['/settings/users', '/']] as const) {
      const plain = await post('/feed/pull', me, { back }, 'form');
      expect([plain.status, plain.headers.get('location')], back).toEqual([303, to]);
    }
    expect((await post('/feed/pull', me, { back: '/loans' }, 'cross-site')).status).toBe(403);
    expect((await a.get('/feed/pull', me.cookie)).status).toBe(404);
  });

  it('a copy that is offline carries no such form: it would ask nobody', async () => {
    const me = await person();
    const offline = instanceA({ ...bindings, FEDERATION_OFFLINE: '1' } as Bindings);
    for (const path of ['/loans', '/borrowed', '/recommendations']) expect(shownForms(await (await offline.get(path, me.cookie)).text()), path).toEqual([]);
  });
});

describe('the share-page cache', () => {
  it('is left warm by the POSTs a page sends for being shown — they write nothing a share page reads — and cleared by any other', async () => {
    const me = await person('admin');
    await connectPeer(peer);
    const shelf = await createLibrary(env.DB, 'Fiction');
    await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'Piranesi', details: '{}' });
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Ours', libraryId: shelf.id });
    clearSharePageCache();
    const cached = async () => (await a.get(`/share/${share.token}`)).headers.get('x-cache');
    expect(await cached()).toBe('miss');
    expect(await cached()).toBe('hit');
    await comment('Piranesi');
    expect((await post('/notifications/seen', me, { upTo: '99' })).status).toBe(200);
    expect((await post('/feed/seen', me, { upTo: '99' })).status).toBe(200);
    expect((await post('/feed/pull', me, { back: '/loans' })).status).toBe(200);
    expect(await cached()).toBe('hit');
    // negative control: an ordinary signed-in write still clears it
    expect((await a.postForm('/libraries', { name: 'Another shelf' }, me.cookie)).status).toBe(302);
    expect(await cached()).toBe('miss');
  });
});

describe('public/shown.js', () => {
  it('posts each form the page carries once it is visible, and is one of the app’s own files', () => {
    expect(shownJs).toContain("document.querySelectorAll('form[data-shown-post]')");
    expect(shownJs).toContain("document.visibilityState !== 'visible'");
    expect(shownJs).toContain("method: 'POST'");
    expect(shownJs).not.toMatch(/\bGET\b.*fetch|innerHTML|eval\(/);
  });
});
