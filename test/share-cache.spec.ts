// The per-isolate share-page cache (ARCH.md §16 #19): keyed by the canonical path and the listing's page number — the
// one query the routes read — so no visitor can evict the real pages with query-string variants; and cleared only by
// a signed-in request that can write, so an anonymous HEAD, OPTIONS, logout or failed login leaves it warm. A page
// number past a listing's last, an item id spelt another way and a HEAD cost D1 nothing once the isolate has the page.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { createItem, createLibrary, createShare, PAGE_SIZE } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import app from '../src/index';
import { as, member } from './member-helpers';

async function raw(method: string, path: string, init: { bindings?: Bindings; body?: string } = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const headers: Record<string, string> = init.body === undefined ? {} : { 'content-type': 'application/x-www-form-urlencoded' };
  const res = await app.fetch(new Request(`http://nalanda.test${path}`, { method, headers, body: init.body, redirect: 'manual' }), init.bindings ?? env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** The same Worker with no database to ask: any D1 call throws (a 500), so an answer that isn't one asked D1 nothing. */
const noDatabase = {
  ...env,
  DB: new Proxy({}, { get: () => () => { throw new Error('D1 was asked'); } }) as unknown as D1Database,
} as Bindings;

const cache = async (path: string) => (await as(null, path)).headers.get('x-cache');

async function shelfShare(items = 1) {
  const lib = await createLibrary(env.DB, 'Books');
  const item = await createItem(env.DB, { libraryId: lib.id, mediaType: 'book', details: '{}', title: 'Public book' });
  for (let at = 1; at < items; at += 50) {
    await env.DB.batch(
      Array.from({ length: Math.min(50, items - at) }, (_, i) =>
        env.DB.prepare("INSERT INTO items (library_id, media_type, title, details) VALUES (?1, 'book', ?2, '{}')").bind(lib.id, `Book ${at + i}`),
      ),
    );
  }
  const token = newShareToken();
  await createShare(env.DB, { token, name: 'Our shelf', libraryId: lib.id });
  return { lib, item, token };
}

beforeEach(() => clearSharePageCache());

describe('the cache key', () => {
  it('is the path and the page, so a junk query string is the same page and can’t evict the real ones', async () => {
    const { token } = await shelfShare();
    expect(await cache(`/share/${token}`)).toBe('miss');
    expect(await cache(`/share/${token}`)).toBe('hit');
    expect(await cache(`/share/${token}?junk=1`)).toBe('hit');
    expect(await cache(`/share/${token}?page=1`)).toBe('hit'); // the first page, spelled out
    for (let i = 0; i < 200; i++) {
      const res = await as(null, `/share/${token}?junk=${i}`);
      expect(res.status).toBe(200);
      expect(res.headers.get('x-cache')).toBe('hit'); // never a fresh render, never a slot of its own
    }
    expect(await cache(`/share/${token}`)).toBe('hit');
  });

  it('keeps each listing page apart, and keys item pages and feeds by their path alone', async () => {
    const { token, item } = await shelfShare(PAGE_SIZE + 1); // two pages: a page past the last is no entry at all (below)
    await as(null, `/share/${token}`);
    expect(await cache(`/share/${token}?page=2`)).toBe('miss'); // negative control: a page the route reads is its own entry
    expect(await cache(`/share/${token}?page=2`)).toBe('hit');
    expect(await cache(`/share/${token}/items/${item.id}`)).toBe('miss');
    expect(await cache(`/share/${token}/items/${item.id}?page=2`)).toBe('hit'); // an item page reads no page
    expect(await cache(`/share/${token}/feed.atom`)).toBe('miss');
    expect(await cache(`/share/${token}/feed.atom?x=1`)).toBe('hit');
  });
});

describe('what one link can make the isolate render', () => {
  it('reads a page number that isn’t one as the first page: one entry, however it is spelt', async () => {
    const { token } = await shelfShare();
    expect(await cache(`/share/${token}`)).toBe('miss');
    for (const page of ['0', '-7', '01', 'x', '1e1', '1.0', '', '%201']) {
      const res = await raw('GET', `/share/${token}?page=${page}`, { bindings: noDatabase });
      expect([page, res.status, res.headers.get('x-cache')]).toEqual([page, 200, 'hit']);
    }
  });

  it('sends a page past the last to the last page, asking D1 nothing once the listing’s length is known', async () => {
    const { token } = await shelfShare(PAGE_SIZE + 1);
    // nothing rendered yet: the first such request is the one render that learns the count, and it is not kept
    const first = await raw('GET', `/share/${token}?page=9`);
    expect([first.status, first.headers.get('location'), first.headers.get('x-cache')]).toEqual([302, `/share/${token}?page=2`, null]);
    for (let page = 3; page < 250; page++) {
      const res = await raw('GET', `/share/${token}?page=${page}`, { bindings: noDatabase });
      expect([page, res.status, res.headers.get('location')]).toEqual([page, 302, `/share/${token}?page=2`]);
    }
    expect(() => noDatabase.DB.prepare('SELECT 1')).toThrow('D1 was asked'); // negative control: any call would have thrown
    // the real pages are one render each, then served
    expect(await cache(`/share/${token}?page=2`)).toBe('miss');
    expect(await cache(`/share/${token}`)).toBe('miss');
    expect(await cache(`/share/${token}?page=2`)).toBe('hit');
    expect(await cache(`/share/${token}`)).toBe('hit');
  });

  it('sends any page of a one-page listing but the first to its bare address, and forgets the count with the cache', async () => {
    const { token, lib } = await shelfShare();
    await as(null, `/share/${token}`);
    const res = await raw('GET', `/share/${token}?page=2`, { bindings: noDatabase });
    expect([res.status, res.headers.get('location')]).toEqual([302, `/share/${token}`]);
    // the shelf grows to two pages by a signed-in write: the count goes with the cache, and page 2 is a page
    const admin = await member('asha', 'admin');
    await env.DB.batch(
      Array.from({ length: PAGE_SIZE }, (_, i) => env.DB.prepare("INSERT INTO items (library_id, media_type, title, details) VALUES (?1, 'book', ?2, '{}')").bind(lib.id, `More ${i}`)),
    );
    expect((await as(admin, '/libraries', { body: { name: 'Another shelf' } })).status).toBeLessThan(400);
    expect(await cache(`/share/${token}?page=2`)).toBe('miss');
  });

  it('serves a gift list’s pages by the same rule', async () => {
    const asha = await member('asha', 'admin');
    const { item } = await shelfShare();
    await env.DB.prepare('INSERT INTO wants (item_id, user_id) VALUES (?1, ?2)').bind(item.id, asha.id).run();
    const token = newShareToken();
    await createShare(env.DB, { token, name: 'Want list', libraryId: null, wantUserId: asha.id, sort: 'title' });
    expect(await cache(`/share/${token}`)).toBe('miss');
    const res = await raw('GET', `/share/${token}?page=40`, { bindings: noDatabase });
    expect([res.status, res.headers.get('location')]).toEqual([302, `/share/${token}`]);
  });

  it('knows an item by its id as the links write it: another spelling is the same 404 as no item, and no entry', async () => {
    const { token, item } = await shelfShare();
    expect(await cache(`/share/${token}/items/${item.id}`)).toBe('miss');
    for (const id of [`0${item.id}`, `00${item.id}`, `${item.id}.0`, `${item.id}e0`, `%20${item.id}`, `0x${item.id.toString(16)}`, `+${item.id}`, `${item.id}%20`]) {
      for (let again = 0; again < 2; again++) {
        const res = await as(null, `/share/${token}/items/${id}`);
        expect([id, res.status, res.headers.get('x-cache')]).toEqual([id, 404, null]); // not kept the second time either
      }
    }
    expect(await cache(`/share/${token}/items/${item.id}`)).toBe('hit');
    expect(await cache(`/share/${token}/items/${item.id + 1}`)).toBeNull(); // negative control: no such item is that 404
  });

  it('keys a page by its address as the router reads it: a percent-escaped spelling is the same entry', async () => {
    const { token, item } = await shelfShare();
    const escaped = `%${token.charCodeAt(0).toString(16)}${token.slice(1)}`;
    expect(await cache(`/share/${token}`)).toBe('miss');
    expect(await cache(`/share/${escaped}`)).toBe('hit');
    expect(await cache(`/share/${token}/items/${item.id}`)).toBe('miss');
    expect(await cache(`/share/${escaped}/items/%3${item.id}`)).toBe(item.id < 10 ? 'hit' : 'miss');
    expect(await cache(`/share/${token}/feed.atom`)).toBe('miss');
    expect(await cache(`/share/${escaped}/feed%2Eatom`)).toBe('hit');
  });

  it('answers HEAD from the cache, and keeps what a HEAD rendered', async () => {
    const { token, item } = await shelfShare();
    await as(null, `/share/${token}`);
    const warm = await raw('HEAD', `/share/${token}`, { bindings: noDatabase });
    expect([warm.status, warm.headers.get('x-cache'), await warm.text()]).toEqual([200, 'hit', '']);
    // cold: the HEAD renders once, as a GET would, and the next reader is served that
    const cold = await raw('HEAD', `/share/${token}/items/${item.id}`);
    expect([cold.status, cold.headers.get('x-cache'), await cold.text()]).toEqual([200, 'miss', '']);
    const then = await raw('GET', `/share/${token}/items/${item.id}`, { bindings: noDatabase });
    expect([then.status, then.headers.get('x-cache')]).toEqual([200, 'hit']);
    expect(await then.text()).toContain('Public book');
  });
});

describe('clearing the cache', () => {
  it('is not done by anyone signed out: a bare logout, a failed login, a wrong pairing code', async () => {
    const { token } = await shelfShare();
    await as(null, `/share/${token}`);
    expect(await cache(`/share/${token}`)).toBe('hit');
    const logout = await raw('POST', '/auth/logout');
    expect(logout.status).toBe(302); // negative control: the request is answered below 400, as the probe found
    expect(await cache(`/share/${token}`)).toBe('hit');
    const login = await raw('POST', '/auth/login', { body: 'username=nobody&password=wrong-password' });
    expect(login.status).toBe(200);
    expect(await cache(`/share/${token}`)).toBe('hit');
    const pair = await raw('POST', '/pair', { body: 'code=0000000000' });
    expect(pair.status).toBeLessThan(500);
    expect(await cache(`/share/${token}`)).toBe('hit');
  });

  it('is still done by a signed-in edit, a share’s rotation and a share setting', async () => {
    const { token, item, lib } = await shelfShare();
    const admin = await member('asha', 'admin');
    const warm = async (path = `/share/${token}`) => {
      await as(null, path);
      expect(await cache(path)).toBe('hit');
    };
    await warm();
    const edit = await as(admin, `/items/${item.id}`, { body: { title: 'Public book, retitled', libraryId: String(lib.id), mediaType: 'book' } });
    expect(edit.status).toBe(302);
    const edited = await as(null, `/share/${token}`);
    expect(edited.headers.get('x-cache')).toBe('miss');
    expect(await edited.text()).toContain('Public book, retitled');

    await warm();
    expect((await as(admin, '/shares/settings', { body: { setting: 'names' } })).status).toBe(302);
    expect(await cache(`/share/${token}`)).toBe('miss');

    await warm();
    const share = await env.DB.prepare('SELECT id FROM shares WHERE token = ?1').bind(token).first<{ id: number }>();
    expect((await as(admin, `/shares/${share!.id}`, { body: { action: 'rotate' } })).status).toBe(302);
    expect((await as(null, `/share/${token}`)).status).toBe(404); // the old link is gone here at once, not in an hour
  });

  it('is not done by a signed-in request that was refused', async () => {
    const { token } = await shelfShare();
    const ravi = await member('ravi');
    await as(null, `/share/${token}`);
    expect((await as(ravi, '/shares/settings', { body: { setting: 'names' } })).status).toBe(403);
    expect(await cache(`/share/${token}`)).toBe('hit');
  });

  it('is not done by an anonymous HEAD of a share page', async () => {
    const { token } = await shelfShare();
    await as(null, `/share/${token}`);
    expect(await cache(`/share/${token}`)).toBe('hit');
    const head = await raw('HEAD', `/share/${token}`);
    expect(head.status).toBe(200);
    expect(await cache(`/share/${token}`)).toBe('hit');
  });

  it('is not done by an anonymous OPTIONS to a route that answers it', async () => {
    const { token } = await shelfShare();
    await as(null, `/share/${token}`);
    expect(await cache(`/share/${token}`)).toBe('hit');
    const options = await raw('OPTIONS', '/login');
    expect(options.status).toBeLessThan(400); // negative control: the request is answered, as the probe found
    expect(await cache(`/share/${token}`)).toBe('hit');
  });
});
