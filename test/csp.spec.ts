// The Content-Security-Policy (ARCH.md §16 #118): every HTML answer the Worker gives carries the strict policy of
// src/lib/csp.ts — its own files only, no inline script, style or handler, no eval — and a page that needs more has
// asked for exactly that, by name, in its route. Held here: a crawl of every kind of page (signed out, a member, an
// admin, a share and its item, a gift list, the print pages, a 404, a 500, an htmx partial) and of what isn't a page
// (JSON, CSV, a feed, a redirect, text); the allowances, each on its own pages and nowhere else; that no served page
// holds anything the policy would refuse; and that the one page the Worker doesn't serve — offline.html — carries the
// same words from public/_headers. test/no-inline.spec.ts is the other half: the source itself.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createSubscription, storeEntries } from '../src/db/federation';
import { addPastRead, createItem, createLibrary, createShare, listShares, setGoal, startRead, updateSiteSettings } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { giftListStamp } from '../src/lib/auth';
import { BARE_POLICY, cspSource, pagePolicy, PERMISSIONS_POLICY, policyFor } from '../src/lib/csp';
import { newShareToken } from '../src/lib/share';
import { PREVIEW_IMAGE_SOURCES } from '../src/metadata/provider';
import app from '../src/index';
import { clearDiscoverCache } from '../src/routes/discover';
import { clearSharePageCache } from '../src/routes/share';
import { budgeted } from '../src/federation/budget';
import { captureErrors } from './console';
import { answerOutbound, connectPeer, instanceA, json as peerJson, makeKeys, makePeer, setUpA, sqlAgo } from './federation-helpers';
import { activateFetchMock, intercept, json } from './fetch-mock';
import { as, book, member, type Member } from './member-helpers';
import { peerSide, theirRecommendation } from './recommend-helpers';

const BASE =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; " +
  "manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

/** A policy as a browser reads it: each directive's name, and its sources. */
function parse(policy: string | null): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const part of (policy ?? '').split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) out[name] = sources;
  }
  return out;
}

const EXPECTED = parse(BASE);
const cspOf = (res: Response) => res.headers.get('content-security-policy');

/**
 * Everything in a page's markup that its policy would refuse, as a list of what and where — empty for a page that
 * works. Inline code first (which no policy here ever allows), then every address the page loads from, against the
 * directive that governs it.
 */
function refusedBy(html: string, policy: Record<string, string[]>): string[] {
  const found: string[] = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\ssrc=/.test(m[1]!) || m[2]!.trim()) found.push(`inline <script>: ${m[0].slice(0, 80)}`);
  }
  if (/<style\b/i.test(html)) found.push('inline <style>');
  for (const m of html.matchAll(/<[a-z][^>]*?\s(style|on[a-z]+)="[^"]*"/gi)) found.push(`${m[1]} attribute: ${m[0].slice(0, 100)}`);
  if (/(?:href|src|action)="\s*javascript:/i.test(html)) found.push('javascript: address');
  if (/\shx-on[:-]/i.test(html)) found.push('hx-on attribute');
  if (/<base\b/i.test(html)) found.push('<base>');
  if (/<(?:iframe|object|embed)\b/i.test(html)) found.push('a frame or an object');

  const allowed = (directive: string, address: string): boolean => {
    const sources = policy[directive] ?? policy['default-src'] ?? [];
    if (address.startsWith('data:')) return sources.includes('data:');
    if (address.startsWith('blob:')) return sources.includes('blob:');
    if (!/^(?:[a-z][a-z0-9+.-]*:)?\/\//i.test(address)) return sources.includes("'self'"); // a path: this origin
    const url = new URL(address, 'https://nalanda.test');
    return sources.some((s) => s === url.origin || (s.startsWith('https://*.') && url.protocol === 'https:' && url.host.endsWith(s.slice('https://*'.length))));
  };
  const check = (directive: string, pattern: RegExp) => {
    for (const m of html.matchAll(pattern)) {
      const address = m[1]!.replace(/&amp;/g, '&');
      if (!allowed(directive, address)) found.push(`${directive} refuses ${address.slice(0, 120)}`);
    }
  };
  check('script-src', /<script\b[^>]*\ssrc="([^"]*)"/gi);
  check('style-src', /<link\b(?=[^>]*\srel="stylesheet")[^>]*\shref="([^"]*)"/gi);
  check('manifest-src', /<link\b(?=[^>]*\srel="manifest")[^>]*\shref="([^"]*)"/gi);
  check('img-src', /<img\b[^>]*\ssrc="([^"]*)"/gi);
  check('img-src', /<source\b[^>]*\ssrcset="([^" ]*)/gi);
  check('img-src', /<link\b(?=[^>]*\srel="(?:icon|apple-touch-icon)")[^>]*\shref="([^"]*)"/gi);
  check('form-action', /<form\b[^>]*\saction="([^"]*)"/gi);
  check('form-action', /\sformaction="([^"]*)"/gi);
  return found;
}

/** A page, held to the base policy (or the one given) — and to holding nothing that policy refuses. */
async function expectPage(res: Response, what: string, status = 200, policy = BASE): Promise<string> {
  expect(res.status, what).toBe(status);
  expect(res.headers.get('content-type'), what).toMatch(/^text\/html/);
  expect(cspOf(res), what).toBe(policy);
  expect(res.headers.get('permissions-policy'), what).toBe(PERMISSIONS_POLICY);
  expect(res.headers.get('x-frame-options'), what).toBe('DENY'); // the older header says what frame-ancestors says
  const html = await res.text();
  expect(refusedBy(html, parse(policy)), what).toEqual([]);
  return html;
}

async function household() {
  const asha = await member('asha', 'admin');
  const ravi = await member('ravi');
  const shelf = await createLibrary(env.DB, 'Fiction');
  const novel = await book(asha, { libraryId: shelf.id, title: 'The Dispossessed', creators: 'Ursula K. Le Guin', length: 400, coverKey: crypto.randomUUID() });
  return { asha, ravi, shelf, novel };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the policy itself', () => {
  it('is the strict one, word for word: nothing inline, no eval, nothing from another origin, no nonce', () => {
    expect(pagePolicy()).toBe(BASE);
    expect(EXPECTED['script-src']).toEqual(["'self'"]);
    expect(EXPECTED['style-src']).toEqual(["'self'"]);
    for (const unsafe of ["'unsafe-inline'", "'unsafe-eval'", "'unsafe-hashes'", "'strict-dynamic'", 'nonce-', 'https:', '*']) {
      for (const sources of Object.values(EXPECTED)) expect(sources.some((s) => s === unsafe || (unsafe === 'nonce-' && s.startsWith("'nonce-")))).toBe(false);
    }
    expect(policyFor('text/html; charset=UTF-8', undefined)).toBe(BASE);
    for (const type of ['application/json', 'text/csv; charset=utf-8', 'application/atom+xml', 'text/plain', 'text/css', null]) {
      expect(policyFor(type, { wasm: true, images: ['https://x.example'] }), String(type)).toBe(BARE_POLICY);
    }
    expect(BARE_POLICY).toBe("default-src 'none'; frame-ancestors 'none'");
  });

  it('takes an allowance only as what it names: WebAssembly on script-src, an origin on img-src', () => {
    expect(pagePolicy({ wasm: true })).toBe(BASE.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'"));
    expect(pagePolicy({ images: ['https://peer.example/some/path?x=1', 'https://peer.example', 'https://*.archive.org'] })).toBe(
      BASE.replace('data: blob:', 'data: blob: https://peer.example https://*.archive.org'),
    );
    // nothing but an origin gets in: no scheme source, no keyword, nothing that could end the directive and start another
    const hostile = ["https://evil.example; script-src 'unsafe-inline'", "'unsafe-inline'", '*', 'https:', 'data:', 'javascript:alert(1)', 'https://a.example b.example', 'ftp://x.example', 'https://user:pw@x.example', '', 'https://*', 'https://*.x.example/;script-src *'];
    expect(pagePolicy({ images: hostile })).toBe(BASE);
    for (const value of hostile) expect(cspSource(value), value).toBeNull();
    expect(cspSource('HTTPS://Peer.Example:8443/x')).toBe('https://peer.example:8443');
    expect(cspSource('http://192.168.1.20:8787')).toBe('http://192.168.1.20:8787'); // a household on a local network
  });
});

describe('every page carries it', () => {
  it('signed out: setup, log in, recover, pair and a join link — and the redirect to them', async () => {
    await expectPage(await as(null, '/setup'), '/setup');
    await member('asha', 'admin');
    for (const path of ['/login', '/recover', '/pair']) await expectPage(await as(null, path), path);
    const join = await as(null, '/join/not-a-real-link');
    await expectPage(join, '/join', join.status);
    const away = await as(null, '/');
    expect(away.status).toBe(302);
    expect(cspOf(away)).toBe(BARE_POLICY);
    expect(away.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
  });

  it('signed in: every page the sidebar reaches, an item, its edit form, the spine view, the year, the print pages — a member and an admin', async () => {
    const { asha, ravi, shelf, novel } = await household();
    await addPastRead(env.DB, novel.id, { status: 'completed', beganOn: null, endedOn: `${new Date().getUTCFullYear()}-01-10` }, ravi.id);
    await setGoal(env.DB, ravi.id, new Date().getUTCFullYear(), 12, { id: ravi.id, admin: false });
    const reading = await book(ravi, { libraryId: shelf.id, title: 'Half read', length: 200 });
    expect(await startRead(env.DB, reading.id, '2026-01-02', ravi.id)).toBe(true);
    expect((await as(ravi, `/items/${reading.id}/progress`, { body: { page: '80' } })).status).toBeLessThan(400);

    const both = [
      '/', '/now', '/search', '/search?q=dispossessed', '/tags', '/series', '/creators', '/publishers', `/libraries/${shelf.id}`,
      `/libraries/${shelf.id}?view=spines`, `/libraries/${shelf.id}?view=grid`, '/wants', '/quotes', '/goals', '/year-in-review',
      '/loans', '/borrowed', '/import', '/bookplates', '/account', `/items/${novel.id}`, `/items/${novel.id}/edit`, `/items/${reading.id}`,
      `/items/${novel.id}/card`, `/libraries/${shelf.id}/cards`, '/discover',
    ];
    for (const who of [ravi, asha]) for (const path of both) await expectPage(await as(who, path), `${who.name} ${path}`);
    for (const path of ['/shares', '/settings/users', '/trash']) await expectPage(await as(asha, path), `admin ${path}`);

    // the bars are drawn — a goal's, a book's, the year's chart — by attributes, never a style
    const overview = await (await as(ravi, '/')).text();
    expect(overview).toMatch(/<svg class="progress-fill" width="\d{1,3}%" aria-hidden="true" focusable="false"><\/svg>/);
    expect(await (await as(ravi, `/items/${reading.id}`)).text()).toContain('<svg class="progress-fill" width="40%" aria-hidden="true" focusable="false"></svg>');
    expect(overview).toMatch(/<rect class="goal-pace" x="\d{1,3}%" width="2" height="14" rx="1">/);
    expect(await (await as(ravi, '/year-in-review')).text()).toMatch(/<svg class="yr-fill" height="100%" aria-hidden="true" focusable="false"><\/svg>/);
  });

  it('a 404 inside the app and out of it, a 403, and a 500 from the error handler', async () => {
    const { asha, ravi } = await household();
    await expectPage(await as(ravi, '/no-such-page'), 'signed-in 404', 404);
    const refused = await as(ravi, '/settings/users'); // admins only
    expect(refused.status).toBe(403);
    expect(cspOf(refused)).toBe(/^text\/html/.test(refused.headers.get('content-type') ?? '') ? BASE : BARE_POLICY);
    const missing = await as(null, '/vendor/nothing.js');
    expect(missing.status).toBe(404);
    expect(cspOf(missing)).toBe(BARE_POLICY);
    const forged = await app.fetch(new Request('http://nalanda.test/auth/logout', { method: 'POST', headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } }), env, createExecutionContext());
    expect(forged.status).toBe(403);
    expect(cspOf(forged)).toBe(BARE_POLICY);

    // a handler that throws: onError's answer leaves through the same middleware
    const logged = captureErrors(); // the page can't be built — a 500, logged as one
    const ctx = createExecutionContext();
    const failed = await app.fetch(new Request('http://nalanda.test/', { headers: { cookie: asha.cookie } }), { ...env, DB: budgeted(env.DB, { left: 1 }) } as Bindings, ctx);
    await waitOnExecutionContext(ctx);
    expect(failed.status).toBe(500);
    expect(logged).toHaveBeenCalled();
    expect(cspOf(failed)).toBe(BARE_POLICY); // plain text: 'Something went wrong.'
    expect(failed.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
  });

  it('an htmx partial, which lands in a page that already has its own', async () => {
    const { ravi, novel } = await household();
    const partial = await as(ravi, `/items/${novel.id}`, { htmx: true });
    await expectPage(partial, 'partial');
    const palette = await as(ravi, '/palette?q=disp', { htmx: true });
    await expectPage(palette, 'palette results');
  });

  it('a share page, its item page, a gift list and their 404 — on a cache hit as on a miss, with no nonce to go stale', async () => {
    const { asha, ravi, shelf, novel } = await household();
    const token = newShareToken();
    await createShare(env.DB, { token, name: 'Ours', libraryId: shelf.id });
    clearSharePageCache();
    const miss = await as(null, `/share/${token}`);
    expect(miss.headers.get('x-cache')).toBe('miss');
    const first = await expectPage(miss, 'share (miss)');
    const hit = await as(null, `/share/${token}`);
    expect(hit.headers.get('x-cache')).toBe('hit');
    expect(await expectPage(hit, 'share (hit)')).toBe(first);
    expect(first).not.toMatch(/nonce/i);
    await expectPage(await as(null, `/share/${token}/items/${novel.id}`), 'share item');
    await expectPage(await as(null, `/share/${token}?view=grid`), 'share grid');
    await expectPage(await as(null, '/share/0000000000000000000000000000dead'), 'share 404', 404);

    const wanted = await createItem(env.DB, { libraryId: shelf.id, title: 'Wanted', copies: 0, details: '{}' });
    await as(ravi, `/items/${wanted.id}/want`, { body: { want: '1' } });
    expect((await as(asha, '/shares', { body: { wantUserId: String(ravi.id), wantStamp: await giftListStamp(env.SESSION_SECRET, ravi) } })).status).toBe(302);
    const gift = (await listShares(env.DB)).at(-1)!;
    clearSharePageCache();
    expect(await expectPage(await as(null, `/share/${gift.token}`), 'gift list')).toContain('Wanted');
  });
});

describe('what is not a page', () => {
  it('JSON, CSV, a feed, a stylesheet and text get default-src none — and a cover and a font keep their own sandbox', async () => {
    const { asha, shelf } = await household();
    const token = newShareToken();
    await createShare(env.DB, { token, name: 'Ours', libraryId: shelf.id });
    for (const path of ['/export.csv', '/strings.json', `/share/${token}/feed.atom`, `/share/${token}/feed.rss`, '/api/v1/me', `/fonts/${crypto.randomUUID()}.woff2.css`]) {
      const res = await as(asha, path);
      expect(res.headers.get('content-type'), path).not.toMatch(/^text\/html/);
      expect(cspOf(res), path).toBe(BARE_POLICY);
    }
    const key = crypto.randomUUID();
    await env.COVERS.put(key, new Uint8Array(900).fill(7), { httpMetadata: { contentType: 'image/jpeg' } });
    expect(cspOf(await as(null, `/covers/${key}`))).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
    const font = crypto.randomUUID();
    await env.COVERS.put(font, new Uint8Array(2000).fill(1), { httpMetadata: { contentType: 'font/woff2' } });
    expect(cspOf(await as(null, `/fonts/${font}`))).toBe("default-src 'none'; sandbox");
  });
});

describe('a household’s display font', () => {
  it('is named by a stylesheet of its own, made from its address alone — public, cacheable, and nothing but a UUID and a format', async () => {
    const key = crypto.randomUUID();
    const res = await as(null, `/fonts/${key}.ttf.css`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('public, max-age=86400');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const css = await res.text();
    expect(css).toContain(`@font-face { font-family: 'Household'; src: url('/fonts/${key}') format('truetype');`);
    expect(css).toContain(":root { --serif: 'Household', 'Eczar',");
    for (const name of [`${key}.svg.css`, `${key}.css`, 'x.woff2.css', `${key}.woff2.css.css`, `${key.toUpperCase()}.woff2.css`, `${key}'); } body { x: url('.woff2.css`]) {
      const other = await as(null, `/fonts/${encodeURIComponent(name)}`);
      expect(other.status, name).toBe(404);
    }
  });
});

describe('what a route asks for', () => {
  const withWasm = BASE.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'");
  const previews = PREVIEW_IMAGE_SOURCES.join(' ');

  it('the scanner’s pages compile WebAssembly — Add, a stocktake — and no other page may', async () => {
    const { ravi, shelf, novel } = await household();
    const add = await as(ravi, '/add');
    await expectPage(add, '/add', 200, withWasm.replace('data: blob:', `data: blob: ${previews}`));
    await expectPage(await as(ravi, `/libraries/${shelf.id}/stocktake`), 'stocktake', 200, withWasm);
    for (const path of ['/', `/libraries/${shelf.id}`, `/items/${novel.id}`, '/account', '/login']) {
      expect(cspOf(await as(ravi, path)), path).not.toContain('wasm-unsafe-eval');
    }
  });

  it('the pages that show a provider’s cover previews name the providers’ image hosts — Add, a look-up on Discover — and only those pages', async () => {
    const { ravi, novel } = await household();
    expect(PREVIEW_IMAGE_SOURCES.every((s) => cspSource(s) === s)).toBe(true); // each is an origin, as written
    expect(parse(cspOf(await as(ravi, '/add')))['img-src']).toEqual(["'self'", 'data:', 'blob:', ...PREVIEW_IMAGE_SOURCES]);
    expect(cspOf(await as(ravi, '/discover'))).toBe(BASE); // nothing looked up: nothing of theirs to show

    await addPastRead(env.DB, novel.id, { status: 'completed', beganOn: null, endedOn: '2026-01-10' }, ravi.id);
    clearDiscoverCache();
    activateFetchMock();
    intercept('https://openlibrary.org', (p) => p.startsWith('/search.json?author='), json({ docs: [{ key: '/works/OL1W', title: 'The Lathe of Heaven', author_name: ['Ursula K. Le Guin'], first_publish_year: 1971, cover_i: 8739161 }] }));
    const looked = await as(ravi, '/discover?author=Ursula%20K.%20Le%20Guin');
    const html = await expectPage(looked, 'discover, looked up', 200, BASE.replace('data: blob:', `data: blob: ${previews}`));
    expect(html).toContain('<img src="https://covers.openlibrary.org/b/id/8739161-L.jpg"'); // the preview the allowance is for
    for (const path of ['/', '/search', `/items/${novel.id}`]) expect(cspOf(await as(ravi, path)), path).toBe(BASE);
  });

  it('a connected household’s covers: the pages that show them name that household’s origin, and no other', async () => {
    const keys = await makeKeys();
    const a = instanceA({ ...env, FEDERATION_PRIVATE_KEY: keys.secret } as Bindings);
    await setUpA();
    const peer = await makePeer('Riverbank library');
    await connectPeer(peer);
    peerSide(peer); // the page pulls outboxes after responding: never the real network
    const ravi: Member = await member('ravi');
    expect((await a.signedPost('/federation/inbox', peer, theirRecommendation(peer))).status).toBe(200);

    const res = await a.get('/recommendations', ravi.cookie);
    const policy = BASE.replace('data: blob:', `data: blob: ${peer.url}`);
    const html = await expectPage(res, '/recommendations', 200, policy);
    expect(html).toContain(`<img class="cover-img" src="${peer.url}/covers/`); // their cover, from their instance
    expect(cspOf(await a.get('/', ravi.cookie))).toBe(BASE); // and nowhere it isn't shown
  });
});

describe('the offline page, which the Worker never serves', () => {
  it('carries the scanner’s policy from public/_headers, word for word, and holds nothing it refuses', async () => {
    const res = await env.ASSETS.fetch('http://nalanda.test/offline.html');
    expect(res.status).toBe(200);
    const policy = pagePolicy({ wasm: true });
    expect(cspOf(res)).toBe(policy);
    expect(res.headers.get('permissions-policy')).toBe(PERMISSIONS_POLICY);
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    const html = await res.text();
    expect(refusedBy(html, parse(policy))).toEqual([]);
    expect(html).toContain('<script src="/offline.js" defer></script>');
    // and only that page: a script, a stylesheet, the worker and the mark have none of their own
    for (const path of ['/app.js', '/boot.js', '/app.css', '/sw.js', '/logo.svg', '/vendor/htmx.min.js']) {
      expect(cspOf(await env.ASSETS.fetch(`http://nalanda.test${path}`)), path).toBeNull();
    }
  });
});

// The pages a share link may also have (ARCH.md §16 #113–#115): Ratings and reviews with its feeds, Reading now, Year
// in review. Public, kept per isolate like the listing, each behind an admin's switch.
describe('a share link’s other pages', () => {
  const year = new Date().getUTCFullYear();
  async function furnished() {
    const { asha, ravi, shelf, novel } = await household();
    await updateSiteSettings(env.DB, { reviewsOnShares: true, nowOnShares: true, yearOnShares: true, goalsOnShares: true, progressOnShares: true, namesOnShares: true });
    await addPastRead(env.DB, novel.id, { status: 'completed', beganOn: null, endedOn: `${year}-01-10` }, ravi.id);
    await book(ravi, { libraryId: shelf.id, title: 'Reviewed', status: 'completed', completedOn: `${year}-02-01`, rating: 9, review: 'An ambiguous utopia.' });
    const reading = await book(ravi, { libraryId: shelf.id, title: 'Half read', length: 200 });
    expect(await startRead(env.DB, reading.id, `${year}-01-02`, ravi.id)).toBe(true);
    expect((await as(ravi, `/items/${reading.id}/progress`, { body: { page: '80' } })).status).toBeLessThan(400);
    const token = newShareToken();
    await createShare(env.DB, { token, name: 'Ours', libraryId: shelf.id });
    clearSharePageCache();
    return { asha, token };
  }

  it('carry the policy on a miss and on a hit, hold nothing it refuses, and draw their bars by attributes', async () => {
    const { token } = await furnished();
    const pages: Record<string, string> = {};
    for (const path of ['reviews', 'now', 'year', `year/${year}`]) {
      const miss = await as(null, `/share/${token}/${path}`);
      expect(miss.headers.get('x-cache'), path).toBe('miss');
      const first = await expectPage(miss, `${path} (miss)`);
      const hit = await as(null, `/share/${token}/${path}`);
      expect(hit.headers.get('x-cache'), path).toBe('hit');
      expect(await expectPage(hit, `${path} (hit)`), path).toBe(first);
      expect(first, path).not.toMatch(/nonce/i);
      pages[path] = first;
    }
    // the year's link preview is tags other programs read, never something the page loads
    expect(pages.year).toContain('<meta property="og:title"');
    expect(pages.year).toMatch(/<svg class="yr-fill" height="100%" aria-hidden="true" focusable="false"><\/svg>/);
    expect(pages.now).toMatch(/<svg class="progress-fill" width="40%" aria-hidden="true" focusable="false"><\/svg>/);
  });

  it('their feeds are XML, and a redirect from the cache’s middleware is a redirect: default-src none', async () => {
    const { token } = await furnished();
    for (const feed of ['reviews.atom', 'reviews.rss']) {
      for (const expected of ['miss', 'hit']) {
        const res = await as(null, `/share/${token}/${feed}`);
        expect(res.status, feed).toBe(200);
        expect(res.headers.get('x-cache'), feed).toBe(expected);
        expect(res.headers.get('content-type'), feed).toMatch(/xml/);
        expect(cspOf(res), `${feed} (${expected})`).toBe(BARE_POLICY);
      }
    }
    // a page past the listing's last: the first ask renders and redirects, the second is sent away by the middleware
    for (const round of ['rendered', 'remembered']) {
      const away = await as(null, `/share/${token}?page=99`);
      expect(away.status, round).toBe(302);
      expect(cspOf(away), round).toBe(BARE_POLICY);
      expect(away.headers.get('permissions-policy'), round).toBe(PERMISSIONS_POLICY);
    }
  });

  it('switched off, each is the share page’s own 404 — a page, with the policy', async () => {
    const { token } = await furnished();
    await updateSiteSettings(env.DB, { reviewsOnShares: false, nowOnShares: false, yearOnShares: false });
    clearSharePageCache();
    for (const path of ['reviews', 'now', 'year']) await expectPage(await as(null, `/share/${token}/${path}`), `${path}, off`, 404);
  });
});

describe('a connected household’s covers, page by page', () => {
  const COVER = '1b4e28ba-2fa1-11d2-883f-0016d3cca427';
  async function connected() {
    const keys = await makeKeys();
    const a = instanceA({ ...env, FEDERATION_PRIVATE_KEY: keys.secret } as Bindings);
    await setUpA();
    const peer = await makePeer('Riverbank library');
    const connection = await connectPeer(peer);
    return { a, peer, connection, cookie: (await member('ravi')).cookie };
  }
  const withPeer = (url: string) => BASE.replace('data: blob:', `data: blob: ${url}`);

  it('/feed names the origins of the households whose cards it shows', async () => {
    const { a, peer, connection, cookie } = await connected();
    const sub = await createSubscription(env.DB, { connectionId: connection.id, viewId: 7, viewName: 'Reading', intervalMinutes: 60, retentionDays: 90, maxEntries: 500 });
    answerOutbound((req) => (new URL(req.url).pathname === '/federation/feed/check' ? peerJson({ invalid: [], viewGone: false }) : peerJson({ view: 7, latest: 0, more: false, entries: [] })));
    expect(cspOf(await a.get('/feed', cookie))).toBe(BASE); // nothing of theirs to show yet
    const item = JSON.stringify({ id: 5, mediaType: 'book', title: 'Piranesi', creators: 'Susanna Clarke', published: '2020', coverKey: COVER, rating: null, review: null, reviewTruncated: false, inCollection: true, completedOn: null, stamp: '0123456789abcdef' });
    await storeEntries(env.DB, sub!.id, [{ remoteId: 1, itemRemoteId: 5, itemStamp: '0123456789abcdef', kind: 'started', publishedAt: sqlAgo(60), item, bytes: item.length }]);
    const html = await expectPage(await a.get('/feed', cookie), '/feed', 200, withPeer(peer.url));
    expect(html).toContain(`src="${peer.url}/covers/${COVER}"`);
  });

  it('a household’s shelf and its item page name that household’s origin', async () => {
    const { a, peer, connection, cookie } = await connected();
    const stamp = '0123456789abcdef';
    const shelf = { view: { id: 7, name: 'Their shelf' }, total: 1, page: 1, pages: 1, items: [{ id: 70, mediaType: 'book', title: 'Free one', creators: 'Someone', published: '2001', coverKey: COVER, rating: null, inCollection: true, available: true, stamp }] };
    const detail = { id: 70, mediaType: 'book', title: 'Free one', creators: 'Someone', publisher: null, published: '2001', description: 'A book.', length: null, coverKey: COVER, rating: null, review: null, inCollection: true, details: {}, completedOn: null, updatedAt: '2026-09-01 10:00:00', available: true, tags: [], stamp };
    answerOutbound((req) => {
      const path = new URL(req.url).pathname;
      return path === '/federation/shelf' ? peerJson(shelf) : path === '/federation/item' ? peerJson(detail) : peerJson({}, 404);
    });
    for (const path of [`/households/${connection.id}/views/7`, `/households/${connection.id}/views/7/items/70`]) {
      const html = await expectPage(await a.get(path, cookie), path, 200, withPeer(peer.url));
      expect(html, path).toContain(`src="${peer.url}/covers/${COVER}"`);
    }
    expect(cspOf(await a.get(`/households/${connection.id}`, cookie))).toBe(BASE); // their list of shelves shows no cover
  });
});
