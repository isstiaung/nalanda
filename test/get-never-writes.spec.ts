// A GET changes nothing (ARCH.md §16 #120; SECURITY.md): every GET route the app registers — read off the Hono
// app's own route table, so a new one joins without being listed — is asked for signed out, as a member, as an
// admin, with an API token and by a signed peer, with realistic ids, over a D1 handle that reports each statement.
// An INSERT, UPDATE, DELETE or REPLACE (or a batch holding one), during the request or in work it left for
// waitUntil, fails the test with the route named. HEAD and OPTIONS are held to the same. What may still write is
// listed below, by name, with its reason — and nothing else may.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createConnectionView, notify } from '../src/db/federation';
import {
  addProgress,
  addPurchaseLink,
  addQuote,
  createApiToken,
  createCustomField,
  createKosyncDevice,
  createItem,
  createLibrary,
  createLoan,
  createPairCode,
  createPairScan,
  createSession,
  createShare,
  deleteItem,
  logPlay,
  saveView,
  setDisplayName,
  setGoal,
  setWant,
  startRead,
  updateSiteSettings,
} from '../src/db/queries';
import type { Bindings } from '../src/env';
import { signRequest } from '../src/federation/signatures';
import { createSessionToken, hashApiToken, hashLinkToken, newApiToken, newLinkToken, newSessionId, SESSION_COOKIE } from '../src/lib/auth';
import { hashSyncKey, md5Hex } from '../src/lib/kosync';
import { newShareToken } from '../src/lib/share';
import app from '../src/index';
import { type Ran, watching, writes } from './d1-watch';
import { A, answerOutbound, connectPeer, json, makeKeys, makePeer, setUpA, type Peer } from './federation-helpers';
import { actor, member, type Member } from './member-helpers';

/**
 * The writes a GET (or HEAD, or OPTIONS) may still make — each one bounded housekeeping that every method does
 * alike, changing nothing a member or an attacker could care about. SECURITY.md names the same list; a statement
 * that isn't matched here fails the crawl.
 */
const HOUSEKEEPING: Array<{ name: string; sql: RegExp; why: string }> = [
  {
    name: 'a device session slides',
    sql: /^update "sessions" set "last_seen_at" = datetime\('now'\) where /,
    why:
      'The session middleware moves a signed-in device’s last-seen time, at most once a day (§16 #98), in the batch that ' +
      'reads the account — for every method, since that is what keeps a session someone uses alive for its 30 days. It ' +
      'changes only that device’s own row, and only to "seen today".',
  },
];

const housekeeping = (sql: string) => HOUSEKEEPING.find((h) => h.sql.test(sql.trim()));

type Who = { name: string; headers: Record<string, string> };
type Found = { method: string; route: string; url: string; who: string; sql: string; via: string };

afterEach(() => vi.unstubAllGlobals());

/** A member signed in on a device of their own: a real session row, last used two days ago, so the first request slides it. */
async function onDevice(m: Member): Promise<Who> {
  const sid = newSessionId();
  await createSession(env.DB, { id: m.id }, { sid, device: 'Crawler · test', replaces: null });
  await env.DB.prepare("UPDATE sessions SET last_seen_at = datetime('now', '-2 days') WHERE id = ?1").bind(sid).run();
  const token = await createSessionToken(env.SESSION_SECRET, { id: m.id, sessionKey: m.sessionKey, sessionGeneration: 0 }, Math.floor(Date.now() / 1000), sid);
  return { name: m.admin ? 'an admin' : 'a member', headers: { cookie: `${SESSION_COOKIE}=${token}` } };
}

async function household() {
  const asha = await member('asha', 'admin');
  const ravi = await member('ravi');
  await setDisplayName(env.DB, asha.id, 'Asha');
  const shelf = await createLibrary(env.DB, 'Fiction');
  const today = new Date().toISOString().slice(0, 10);
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  expect(await createCustomField(env.DB, { name: 'Signed', kind: 'bool', onShares: true })).toBe('created');

  const book = await createItem(env.DB, {
    libraryId: shelf.id, mediaType: 'book', title: 'Piranesi', creators: 'Susanna Clarke', publisher: 'Bloomsbury', length: 272, isbn13: '9781635575637',
    status: 'completed', beganOn: ago(40), completedOn: ago(30), rating: 9, review: 'A house of tides.', addedBy: asha.id, details: '{}',
  });
  await startRead(env.DB, book.id, today, ravi.id);
  await addProgress(env.DB, book.id, 40, ravi.id);
  await addQuote(env.DB, book.id, asha.id, { text: 'The beauty of the House is immeasurable.', page: '5', note: null, shared: true });
  await createLoan(env.DB, { itemId: book.id, borrower: 'Dee', contact: null, dueOn: ago(-14), note: null });
  const record = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'vinyl', title: 'Blue', creators: 'Joni Mitchell', addedBy: asha.id, details: '{}' });
  await logPlay(env.DB, record.id, ago(3), asha.id);
  const game = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'boardgame', title: 'Azul', addedBy: asha.id, details: '{}' });
  await logPlay(env.DB, game.id, ago(2), asha.id, [{ userId: asha.id, name: null, won: true }, { userId: null, name: 'Guest', won: false }]);
  const [play] = (await env.DB.prepare('SELECT id FROM plays WHERE item_id = ?1').bind(game.id).all<{ id: number }>()).results;
  const wanted = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'Kindred', creators: 'Octavia Butler', copies: 0, addedBy: asha.id, details: '{}' });
  await setWant(env.DB, wanted.id, asha.id, true);
  await addPurchaseLink(env.DB, wanted.id, { label: 'A shop', url: 'https://shop.example/kindred' });
  // a series, a tag
  await env.DB.batch([
    env.DB.prepare("INSERT INTO series (name, key, total) VALUES ('The House', 'the house', 3)"),
    env.DB.prepare('UPDATE items SET series_id = (SELECT max(id) FROM series), series_number = 1 WHERE id = ?1').bind(book.id),
    env.DB.prepare("INSERT INTO tags (name) VALUES ('fantasy')"),
    env.DB.prepare('INSERT INTO item_tags (item_id, tag_id) SELECT ?1, max(id) FROM tags').bind(book.id),
  ]);
  const series = (await env.DB.prepare('SELECT max(id) AS id FROM series').first<{ id: number }>())!.id;
  // the trash: one just deleted, one past its thirty days — which a visit to the page once purged
  for (const title of ['Doomed', 'Long gone']) {
    const doomed = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title, addedBy: asha.id, details: '{}' });
    await deleteItem(env.DB, doomed.id, { id: asha.id, sessionKey: asha.sessionKey });
  }
  await env.DB.prepare("UPDATE trash SET deleted_at = datetime('now', '-45 days'), cover_key = 'cover-long-gone' WHERE title = 'Long gone'").run();

  await saveView(env.DB, { libraryId: shelf.id, name: 'Unread', params: 'status=not_started', createdBy: asha.id });
  await setGoal(env.DB, asha.id, new Date().getUTCFullYear(), 12, actor(asha));
  // every switch on: each public page there is, is there
  await updateSiteSettings(env.DB, {
    progressOnShares: true, namesOnShares: true, reviewsOnShares: true, nowOnShares: true, yearOnShares: true, goalsOnShares: true,
    progressToConnections: true, namesToConnections: true, goalsToConnections: true,
  });
  const shelfShare = await createShare(env.DB, { token: newShareToken(), name: 'Our fiction', libraryId: shelf.id });
  const giftShare = await createShare(env.DB, { token: newShareToken(), name: 'Wants', libraryId: null, wantUserId: asha.id });
  // a cover and a display font in the bucket, as /covers/:key and /fonts/:key serve them
  const cover = crypto.randomUUID();
  const font = crypto.randomUUID();
  await env.COVERS.put(cover, new Uint8Array([137, 80, 78, 71]), { httpMetadata: { contentType: 'image/png' } });
  await env.COVERS.put(font, new Uint8Array([119, 79, 70, 50]), { httpMetadata: { contentType: 'font/woff2' } });
  await env.DB.prepare('UPDATE items SET cover_key = ?1 WHERE id = ?2').bind(cover, book.id).run();

  // an API token of the member's
  const apiToken = newApiToken();
  expect(await createApiToken(env.DB, { id: ravi.id, sessionKey: ravi.sessionKey, sessionGeneration: 0 }, 'crawler', await hashApiToken(apiToken))).not.toBeNull();

  // a KOReader device of the member's (§16 #116), and a book it has reported: what a device's GETs read back
  const kosyncKey = await md5Hex('crawler-kosync-password');
  expect(await createKosyncDevice(env.DB, { id: ravi.id, sessionKey: ravi.sessionKey }, 'Kobo', 'crawlerkobo', await hashSyncKey(kosyncKey))).not.toBeNull();
  const kosyncDocument = 'c0ffee00c0ffee00c0ffee00c0ffee00';
  await env.DB.prepare(
    "INSERT INTO kosync_documents (user_id, session_key, document, item_id, progress, percentage, device, synced_at) VALUES (?1, ?2, ?3, ?4, '/body/p[1]', 0.25, 'Kobo', 1000)",
  ).bind(ravi.id, ravi.sessionKey, kosyncDocument, book.id).run();

  // signing in from another device, both ways, and a one-time link — each waiting to be used
  await createPairCode(env.DB, { id: asha.id, sessionKey: asha.sessionKey, sessionGeneration: 0 }, await hashLinkToken('CRAWLCODE'), 5);
  const poll = newLinkToken();
  const approve = newLinkToken();
  await createPairScan(env.DB, { pollHash: await hashLinkToken(poll), approveHash: await hashLinkToken(approve), matchDigits: '42', device: 'Firefox · Linux', place: null, country: null }, 5);
  // …and one the phone has approved: the new device's poll is what claims it
  const approvedPoll = newLinkToken();
  await createPairScan(env.DB, { pollHash: await hashLinkToken(approvedPoll), approveHash: await hashLinkToken(newLinkToken()), matchDigits: '17', device: 'Safari · iOS', place: null, country: null }, 5);
  await env.DB.prepare("UPDATE device_pairings SET user_id = ?1, session_key = ?2, generation = 0, approved_at = datetime('now') WHERE poll_hash = ?3")
    .bind(ravi.id, ravi.sessionKey, await hashLinkToken(approvedPoll))
    .run();
  const join = newLinkToken();
  await env.DB.prepare("INSERT INTO account_links (user_id, session_key, purpose, token_hash, expires_at) VALUES (?1, ?2, 'reset', ?3, datetime('now', '+7 days'))")
    .bind(ravi.id, ravi.sessionKey, await hashLinkToken(join))
    .run();
  // login attempts old enough to be swept by whoever sweeps

  // connections: a peer, a view it may read, what we follow of theirs, and news waiting on both pages
  const keys = await makeKeys();
  await setUpA();
  const peer = await makePeer('Riverbank library');
  const connection = await connectPeer(peer);
  const view = await createConnectionView(env.DB, { name: 'All', libraryId: null, mediaType: null, status: null, owned: null });
  await env.DB.prepare(
    `INSERT INTO feed_subscriptions (connection_id, view_id, view_name, interval_minutes, retention_days, max_entries, removed_unseen, last_pulled_at)
     VALUES (?1, 7, 'Their shelf', 60, 90, 500, 2, datetime('now', '-3 days'))`,
  ).bind(connection.id).run();
  const item = JSON.stringify({ id: 5, stamp: '2026-01-01 00:00:00', title: 'Their Dune', creators: 'Frank Herbert', mediaType: 'book', coverKey: null, rating: 8, review: 'Sand.', inCollection: true });
  await env.DB.prepare(
    `INSERT INTO remote_activities (subscription_id, remote_id, item_remote_id, item_stamp, kind, published_at, item, bytes)
     SELECT max(id), 1, 5, '2026-01-01 00:00:00', 'reviewed', datetime('now', '-1 hour'), ?1, ?2 FROM feed_subscriptions`,
  ).bind(item, item.length).run();
  await notify(env.DB, { kind: 'comment', householdName: peer.name, subject: 'Piranesi', href: `/items/${book.id}` });
  await notify(env.DB, { kind: 'connection_request', householdName: 'Hilltop', href: '/connections' });
  await env.DB.prepare("INSERT INTO notifications (kind, household_name, subject, href, at) VALUES ('comment', 'Old', 'Old', '/items/1', datetime('now', '-400 days'))").run();

  return {
    asha, ravi, shelf, cover, font, book, record, game, wanted, play: play!.id, series, shelfShare, giftShare, apiToken, poll, approve, approvedPoll, join, keys, peer, connection, view,
    kosyncKey, kosyncDocument,
    kosyncRow: (await env.DB.prepare('SELECT id FROM kosync_documents').first<{ id: number }>())!.id,
    trashId: (await env.DB.prepare("SELECT id FROM trash WHERE title = 'Doomed'").first<{ id: number }>())!.id,
  };
}

type Household = Awaited<ReturnType<typeof household>>;

/**
 * The addresses each route is asked at. A route without a parameter is asked as it is written, so a new one joins
 * by being registered; one with a parameter, or that does nothing without a query, must be given realistic values
 * here — a parameterised route missing from this table fails the test rather than going unasked.
 */
function addresses(h: Household): Record<string, string[]> {
  // the year the fixture's book was finished in (thirty days back), not today's: in January that is last year, and a
  // link has a year page only for a year with something in it
  const year = new Date(Date.now() - 30 * 86_400_000).getUTCFullYear();
  const share = h.shelfShare.token;
  const gift = h.giftShare.token;
  const v = h.view.id;
  return {
    '/join/:token': [`/join/${h.join}`, `/join/${newLinkToken()}`],
    '/pair/approve/:token': [`/pair/approve/${h.approve}`],
    '/share/:token': [`/share/${share}`, `/share/${gift}`, `/share/${share}?q=piranesi&sort=title`, `/share/${newShareToken()}`],
    '/share/:token/feed.atom': [`/share/${share}/feed.atom`, `/share/${gift}/feed.atom`],
    '/share/:token/feed.rss': [`/share/${share}/feed.rss`],
    '/share/:token/reviews': [`/share/${share}/reviews`],
    '/share/:token/reviews.atom': [`/share/${share}/reviews.atom`],
    '/share/:token/reviews.rss': [`/share/${share}/reviews.rss`],
    '/share/:token/now': [`/share/${share}/now`],
    '/share/:token/year': [`/share/${share}/year`],
    '/share/:token/year/:year': [`/share/${share}/year/${year}`],
    '/share/:token/items/:id': [`/share/${share}/items/${h.book.id}`, `/share/${gift}/items/${h.wanted.id}`],
    '/covers/:key': [`/covers/${h.cover}`, `/covers/${crypto.randomUUID()}`],
    '/fonts/:key': [`/fonts/${h.font}`, `/fonts/${crypto.randomUUID()}`],
    '/connect': ['/connect', `/connect?invite=${newLinkToken()}&from=${encodeURIComponent(h.peer.url)}`],
    '/federation/views': ['/federation/views'],
    '/federation/feed': [`/federation/feed?view=${v}&since=0`],
    '/federation/outbox': ['/federation/outbox?since=0'],
    '/federation/shelf': [`/federation/shelf?view=${v}`, `/federation/shelf?view=${v}&page=1`],
    '/federation/find': ['/federation/find?type=book&title=x'],
    '/federation/item': [`/federation/item?view=${v}&id=${h.book.id}`],
    '/api/v1/items': ['/api/v1/items', `/api/v1/items?library=${h.shelf.id}&after=0`],
    '/api/v1/items/:id': [`/api/v1/items/${h.book.id}`],
    '/api/v1/search': ['/api/v1/search?q=piranesi'],
    '/account/koreader/documents/:id': [`/account/koreader/documents/${h.kosyncRow}`, `/account/koreader/documents/${h.kosyncRow}?q=piranesi`, '/account/koreader/documents/999999'],
    '/kosync/syncs/progress/:document': [`/kosync/syncs/progress/${h.kosyncDocument}`, `/kosync/syncs/progress/${'0'.repeat(32)}`, '/kosync/syncs/progress/has:colon'],
    '/libraries/:id': [`/libraries/${h.shelf.id}`, `/libraries/${h.shelf.id}?view=covers&status=completed&q=piranesi`, `/libraries/${h.shelf.id}?view=spines`],
    '/libraries/:id/stocktake': [`/libraries/${h.shelf.id}/stocktake`],
    '/libraries/:id/stocktake/check': [`/libraries/${h.shelf.id}/stocktake/check?code=9781635575637`],
    '/libraries/:id/cards': [`/libraries/${h.shelf.id}/cards`],
    '/items/:id': [`/items/${h.book.id}`, `/items/${h.record.id}`, `/items/${h.game.id}`, `/items/${h.wanted.id}`],
    '/items/:id/edit': [`/items/${h.book.id}/edit`],
    '/items/:id/plays': [`/items/${h.game.id}/plays`],
    '/items/:id/plays/:playId/players': [`/items/${h.game.id}/plays/${h.play}/players`],
    '/items/:id/card': [`/items/${h.book.id}/card`],
    '/add/results': ['/add/results?barcode=9780441478125', '/add/results?q=dune&type=book'],
    '/add/review': ['/add/review?barcode=9780441478125'],
    '/api/lookup': ['/api/lookup?barcode=9780441478125'],
    '/tags/:name': ['/tags/fantasy'],
    '/series/:id': [`/series/${h.series}`],
    '/series/:id/find': [`/series/${h.series}/find`],
    '/creators/:name': [`/creators/${encodeURIComponent('Susanna Clarke')}`],
    '/publishers/:name': ['/publishers/Bloomsbury'],
    '/search': ['/search', '/search?q=piranesi'],
    '/palette': ['/palette', '/palette?q=pir'],
    '/export.csv': ['/export.csv', '/export.csv?after=0'],
    '/strings/:file': ['/strings/hi.json'],
    '/connections/:id/feed': [`/connections/${h.connection.id}/feed`],
    '/feed': ['/feed', '/feed?before=2999-01-01%2000:00:00~1'],
    '/households/:id': [`/households/${h.connection.id}`],
    '/households/:id/views/:viewId': [`/households/${h.connection.id}/views/7`],
    '/households/:id/views/:viewId/items/:itemId': [`/households/${h.connection.id}/views/7/items/5`],
    '/trash': ['/trash', '/trash?expired=1', `/trash?noshelf=${h.trashId}`],
    '/bookplates': ['/bookplates', '/bookplates?count=6&line=Ex+libris'],
    '/year-in-review': ['/year-in-review', `/year-in-review?year=${year}`],
    '/play': ['/play', '/play?players=2'],
    '/spin': ['/spin', '/spin?unplayed=1'],
  };
}

describe('a GET, a HEAD or an OPTIONS', () => {
  it('never writes to the database, on any route the app registers, whoever asks', async () => {
    const h = await household();
    const bindings = { ...env, FEDERATION_PRIVATE_KEY: h.keys.secret } as Bindings;
    // every outbound request is answered: the connected household lists the view we follow, and has nothing else to
    // say; a metadata provider knows nothing. So a page that reads from them renders, and whatever it would write on
    // hearing back is exercised as far as "they had no news".
    answerOutbound((req) =>
      new URL(req.url).pathname === '/federation/views'
        ? json({ views: [{ id: 7, name: 'Their shelf', itemCount: 1, recent: { days: 90, activities: 1, bytes: 200 } }] })
        : json({ error: 'nothing here' }, 404),
    );

    const table = addresses(h);
    const routes = [...new Set(app.routes.filter((r) => r.method === 'GET' && !r.path.includes('*')).map((r) => r.path))];
    expect(routes.length).toBeGreaterThan(80); // the table was read: the app registers some ninety GET routes
    const unaddressed = routes.filter((r) => r.includes(':') && !table[r]);
    expect(unaddressed, 'a GET route with a parameter needs realistic values in addresses()').toEqual([]);
    expect(Object.keys(table).filter((r) => !routes.includes(r)), 'addresses() names a route the app no longer registers').toEqual([]);

    const anon: Who = { name: 'signed out', headers: {} };
    const people: Who[] = [anon, await onDevice(h.ravi), await onDevice(h.asha)];
    const token: Who = { name: 'an API token', headers: { authorization: `Bearer ${h.apiToken}` } };
    // KOReader (§16 #116): its device signed in, and a wrong key — a failed GET is refused and counted nowhere
    const kobo: Who = { name: 'a KOReader device', headers: { 'x-auth-user': 'crawlerkobo', 'x-auth-key': h.kosyncKey } };
    const wrongKobo: Who = { name: 'a KOReader device with a wrong key', headers: { 'x-auth-user': 'crawlerkobo', 'x-auth-key': '0'.repeat(32) } };
    const pairing: Who = { name: 'the new device, waiting', headers: { cookie: `nalanda_pair=${h.poll}`, 'HX-Request': 'true' } };
    const approved: Who = { name: 'the new device, approved', headers: { cookie: `nalanda_pair=${h.approvedPoll}`, 'HX-Request': 'true' } };

    const found: Found[] = [];
    const allowed = new Map<string, number>();
    const answered = new Set<string>(); // the routes that gave someone what they asked for
    let asked = 0;

    const ask = async (method: string, route: string, url: string, who: Who, signedBy?: Peer) => {
      const ran: Ran[] = [];
      const ctx = createExecutionContext();
      const full = `${A.url}${url}`;
      const headers = signedBy ? { ...(await signRequest({ method, url: full, keyid: signedBy.url, privateKey: signedBy.pair.privateKey })) } : who.headers;
      const res = await app.fetch(new Request(full, { method, headers, redirect: 'manual' }), { ...bindings, DB: watching(env.DB, (s) => ran.push(s)) }, ctx);
      await res.arrayBuffer(); // a streamed body reads as it is pulled
      await waitOnExecutionContext(ctx); // and whatever the request left for after its response
      asked++;
      expect(res.status, `${method} ${url} as ${who.name}`).toBeLessThan(500);
      if (method === 'GET' && res.status < 400) answered.add(route);
      for (const s of ran) {
        if (!writes(s.sql) && !s.written) continue;
        const ok = housekeeping(s.sql);
        if (ok) allowed.set(ok.name, (allowed.get(ok.name) ?? 0) + 1);
        else found.push({ method, route, url, who: who.name, sql: s.sql.replace(/\s+/g, ' ').trim().slice(0, 160), via: s.via });
      }
    };

    for (const route of routes) {
      for (const url of table[route] ?? [route]) {
        const askers: Array<[Who, Peer?]> = people.map((p) => [p]);
        if (route.startsWith('/api/v1/')) askers.push([token]);
        if (route.startsWith('/kosync/')) askers.push([kobo], [wrongKobo]);
        if (route.startsWith('/federation/') && route !== '/federation/export.json') askers.push([{ name: 'a connected household', headers: {} }, h.peer]);
        for (const [who, peer] of askers) {
          await ask('GET', route, url, who, peer);
          await ask('HEAD', route, url, who, peer);
          await ask('OPTIONS', route, url, who, peer);
        }
      }
    }
    // a path nothing serves, and the paths only POSTs are registered at, are no way round either
    for (const url of ['/nowhere', '/kosync/nowhere', '/kosync/users/create', '/kosync/syncs/progress', '/items', '/auth/logout', '/notifications/seen', '/feed/seen', '/feed/pull', '/pair/scan/status', `/trash/${h.trashId}/discard`]) {
      for (const who of [...people, pairing, approved]) for (const method of ['GET', 'HEAD', 'OPTIONS']) await ask(method, '(no GET route)', url, who);
    }

    const said = [...new Set(found.map((f) => `${f.method} ${f.route} as ${f.who} [${f.via}]: ${f.sql}`))];
    expect(said, 'a GET, HEAD or OPTIONS wrote to the database').toEqual([]);

    // The crawl went somewhere: every route gave at least one of its askers a page, a file or a redirect — not a
    // wall of 404s that would have written nothing whatever the handler does. The one that answers nobody says why.
    expect(asked).toBeGreaterThan(routes.length * 9);
    expect(routes.filter((r) => !answered.has(r))).toEqual(['/setup']); // 404 for good once the first admin exists
    // and the exception was exercised: each device's first request slid its session, and nothing else was let through
    expect([...allowed.keys()]).toEqual(['a device session slides']);
    const slid = await env.DB.prepare("SELECT count(*) AS n FROM sessions WHERE last_seen_at > datetime('now', '-1 hour')").first<{ n: number }>();
    expect(slid!.n).toBe(2);
    // every registered route, three times over (signed out, member, admin): ~6 s on a CI runner, past vitest's 5 s
  }, 60_000);

  it('writes nothing on an instance nobody has set up yet, where /setup is the page that answers', async () => {
    const found: string[] = [];
    const statuses = new Map<string, number>();
    const routes = [...new Set(app.routes.filter((r) => r.method === 'GET' && !r.path.includes('*') && !r.path.includes(':')).map((r) => r.path))];
    for (const route of routes) {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        const ctx = createExecutionContext();
        const res = await app.fetch(
          new Request(`${A.url}${route}`, { method, redirect: 'manual' }),
          { ...env, DB: watching(env.DB, (s) => (writes(s.sql) || s.written ? found.push(`${method} ${route}: ${s.sql.slice(0, 120)}`) : 0)) },
          ctx,
        );
        await res.arrayBuffer();
        await waitOnExecutionContext(ctx);
        expect(res.status, `${method} ${route}`).toBeLessThan(500);
        if (method === 'GET') statuses.set(route, res.status);
      }
    }
    expect(found).toEqual([]);
    expect(statuses.get('/setup')).toBe(200);
    expect(statuses.get('/login')).toBe(302); // to /setup
    expect(await env.DB.prepare('SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM libraries) AS n').first()).toEqual({ n: 0 });
  });
});
