// Route-level: the add flow's "Log — not owned" action and the copies=0 lend guard,
// driven through the real app (session cookie + browser-faithful CSRF headers).
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLibrary, createUser, getItem, listShares, tagsForItem } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import { expectOnlyBudgetErrors } from './console';
import { jpegBytes } from './fetch-mock';
import { createSessionToken, SESSION_COOKIE } from '../src/lib/auth';
import app from '../src/index';

async function seedSession() {
  const user = await createUser(env.DB, {
    username: `u-${crypto.randomUUID().slice(0, 8)}`,
    passwordHash: 'pbkdf2$100000$x$y',
    role: 'admin', // share-view publishing is admin-only
    mustChangePassword: false,
  });
  const lib = await createLibrary(env.DB, 'Shelf');
  const token = await createSessionToken(env.SESSION_SECRET, user, Math.floor(Date.now() / 1000));
  return { lib, cookie: `${SESSION_COOKIE}=${token}` };
}

async function post(path: string, body: Record<string, string>, cookie: string, bindings: Bindings = env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`http://nalanda.test${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-site': 'same-origin',
        cookie,
      },
      body: new URLSearchParams(body).toString(),
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

describe('add flow: Log — not owned', () => {
  it('creates a copies=0 entry and redirects to the edit form', async () => {
    const { lib, cookie } = await seedSession();
    const res = await post(
      '/items',
      { title: 'Piranesi', libraryId: String(lib.id), mediaType: 'book', logOnly: '1' },
      cookie,
    );
    expect(res.status).toBe(302);
    const location = res.headers.get('location')!;
    expect(location).toMatch(/^\/items\/\d+\/edit$/);

    const id = Number(location.match(/\d+/)![0]);
    const item = await getItem(env.DB, id);
    expect(item!.copies).toBe(0);
    expect(item!.title).toBe('Piranesi');
  });

  it('mark-owned flips a copies=0 item to owned in place, without a form', async () => {
    const { lib, cookie } = await seedSession();
    const logged = await post(
      '/items',
      { title: 'TBR Pickup', libraryId: String(lib.id), mediaType: 'book', logOnly: '1' },
      cookie,
    );
    const id = Number(logged.headers.get('location')!.match(/\d+/)![0]);
    expect((await getItem(env.DB, id))!.copies).toBe(0);

    const res = await post(`/items/${id}/mark-owned`, {}, cookie);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Owned');
    expect((await getItem(env.DB, id))!.copies).toBe(1);

    // idempotent: already-owned items are left alone (no accidental copy bump)
    const again = await post(`/items/${id}/mark-owned`, {}, cookie);
    expect(again.status).toBe(200);
    expect((await getItem(env.DB, id))!.copies).toBe(1);
  });

  it('mark-not-owned reverses the toggle, and round-trips', async () => {
    const { lib, cookie } = await seedSession();
    const added = await post('/items', { title: 'Round Trip', libraryId: String(lib.id), mediaType: 'book' }, cookie);
    const id = Number(added.headers.get('location')!.match(/\d+/)![0]);
    expect((await getItem(env.DB, id))!.copies).toBe(1); // normal add defaults to owned

    const res = await post(`/items/${id}/mark-not-owned`, {}, cookie);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Not owned');
    expect((await getItem(env.DB, id))!.copies).toBe(0);

    // idempotent: already-logged items are left alone
    const again = await post(`/items/${id}/mark-not-owned`, {}, cookie);
    expect(again.status).toBe(200);
    expect((await getItem(env.DB, id))!.copies).toBe(0);

    // and back
    const backToOwned = await post(`/items/${id}/mark-owned`, {}, cookie);
    expect(await backToOwned.text()).toContain('Owned');
    expect((await getItem(env.DB, id))!.copies).toBe(1);
  });

  it('leaves a real copy count alone — the toggle only spans 0 and 1', async () => {
    const { lib, cookie } = await seedSession();
    const added = await post(
      '/items',
      { title: 'Three Copies', libraryId: String(lib.id), mediaType: 'boardgame', copies: '3' },
      cookie,
    );
    const id = Number(added.headers.get('location')!.match(/\d+/)![0]);
    expect((await getItem(env.DB, id))!.copies).toBe(3);

    // the UI offers no toggle here, and a hand-rolled POST must not zero the count
    const res = await post(`/items/${id}/mark-not-owned`, {}, cookie);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('3 copies');
    expect((await getItem(env.DB, id))!.copies).toBe(3);
  });

  it('a normal add still defaults to one copy and lands on the detail page', async () => {
    const { lib, cookie } = await seedSession();
    const res = await post('/items', { title: 'Owned Book', libraryId: String(lib.id), mediaType: 'book' }, cookie);
    const location = res.headers.get('location')!;
    expect(location).toMatch(/^\/items\/\d+$/);
    const item = await getItem(env.DB, Number(location.match(/\d+/)![0]));
    expect(item!.copies).toBe(1);
  });

  it('published view links expose only matching items to the public', async () => {
    const { lib, cookie } = await seedSession();
    const owned = await post('/items', { title: 'Owned Novel', libraryId: String(lib.id), mediaType: 'book' }, cookie);
    const ownedId = Number(owned.headers.get('location')!.match(/\d+/)![0]);
    const logged = await post(
      '/items',
      { title: 'Reviewed Only', libraryId: String(lib.id), mediaType: 'book', logOnly: '1' },
      cookie,
    );
    const loggedId = Number(logged.headers.get('location')!.match(/\d+/)![0]);

    // admin publishes a "not owned" view of this shelf
    const create = await post(
      '/shares',
      { libraryId: String(lib.id), name: 'My reviews', owned: '0', sort: 'title' },
      cookie,
    );
    expect(create.status).toBe(302);
    const [view] = await listShares(env.DB, lib.id);
    expect(view).toBeDefined();

    const publicGet = async (path: string) => {
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`http://nalanda.test${path}`), env, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    const listing = await publicGet(`/share/${view!.token}`);
    expect(listing.status).toBe(200);
    const html = await listing.text();
    expect(html).toContain('Reviewed Only');
    expect(html).toContain('My reviews'); // the view's name is the page title
    expect(html).not.toContain('Owned Novel'); // outside the view's filters

    expect((await publicGet(`/share/${view!.token}/items/${loggedId}`)).status).toBe(200);
    expect((await publicGet(`/share/${view!.token}/items/${ownedId}`)).status).toBe(404); // no id-walking out of scope
  });

  it('share pages are served from the isolate memory cache on repeat reads', async () => {
    const { lib, cookie } = await seedSession();
    await post('/items', { title: 'Cached Once', libraryId: String(lib.id), mediaType: 'book' }, cookie);
    await post('/shares', { libraryId: String(lib.id), name: 'Cache test', sort: 'title' }, cookie);
    const [view] = await listShares(env.DB, lib.id);

    const publicGet = async () => {
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`http://nalanda.test/share/${view!.token}`), env, ctx);
      await waitOnExecutionContext(ctx);
      return res;
    };
    const first = await publicGet();
    expect(first.headers.get('x-cache')).toBe('miss');
    const second = await publicGet();
    expect(second.headers.get('x-cache')).toBe('hit');
    expect(await second.text()).toBe(await first.text());
    expect(await second.headers.get('content-type')).toContain('text/html');

    // any successful mutation clears this isolate's cache — the edit goes public now
    await post('/items', { title: 'Cache Buster', libraryId: String(lib.id), mediaType: 'book' }, cookie);
    const third = await publicGet();
    expect(third.headers.get('x-cache')).toBe('miss');
    expect(await third.text()).toContain('Cache Buster');
  });

  it('reviewed_in blog links render as links on item and share pages; junk filtered', async () => {
    const { lib, cookie } = await seedSession();
    const res = await post(
      '/items',
      {
        title: 'Linked Book',
        libraryId: String(lib.id),
        mediaType: 'book',
        reviewedIn: 'https://blog.example/june-reading\nnot-a-url\nhttps://blog.example/best-of-2026',
      },
      cookie,
    );
    const id = Number(res.headers.get('location')!.match(/\d+/)![0]);

    const get = async (path: string, withCookie?: string) => {
      const ctx = createExecutionContext();
      const r = await app.fetch(
        new Request(`http://nalanda.test${path}`, { headers: withCookie ? { cookie: withCookie } : {} }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      return r.text();
    };

    const itemHtml = await get(`/items/${id}`, cookie);
    expect(itemHtml).toContain('href="https://blog.example/june-reading"');
    expect(itemHtml).toContain('href="https://blog.example/best-of-2026"');
    expect(itemHtml).not.toContain('not-a-url'); // non-URLs are dropped at save time

    await post('/shares', { libraryId: String(lib.id), name: 'Everything', sort: 'title' }, cookie);
    const [view] = await listShares(env.DB, lib.id);
    const shareHtml = await get(`/share/${view!.token}/items/${id}`);
    expect(shareHtml).toContain('href="https://blog.example/june-reading"'); // details are public
  });

  it('refuses to lend a copies=0 entry', async () => {
    const { lib, cookie } = await seedSession();
    const add = await post(
      '/items',
      { title: 'Logged Only', libraryId: String(lib.id), mediaType: 'book', logOnly: '1' },
      cookie,
    );
    const id = Number(add.headers.get('location')!.match(/\d+/)![0]);
    const loan = await post(`/items/${id}/loan`, { borrower: 'Ana' }, cookie);
    expect(loan.status).toBe(400);
  });
});

describe('the form’s tags', () => {
  it('takes up to 50 tags of up to 100 characters, and refuses more with the reason — on add and on edit', async () => {
    const { lib, cookie } = await seedSession();
    const base = { title: 'Tagged', libraryId: String(lib.id), mediaType: 'book', status: 'not_started' };
    const added = await post('/items', { ...base, tags: Array.from({ length: 51 }, (_, i) => `t${i}`).join(',') }, cookie);
    expect(added.status).toBe(400);
    expect(await added.text()).toContain('An item takes up to 50 tags, each up to 100 characters.');
    expect((await env.DB.prepare('SELECT count(*) AS n FROM items').first<{ n: number }>())!.n).toBe(0);
    const ok = await post('/items', { ...base, tags: Array.from({ length: 50 }, (_, i) => `t${i}`).join(',') }, cookie);
    expect(ok.status).toBe(302);
    const id = Number(ok.headers.get('location')!.match(/\/items\/(\d+)/)![1]);
    expect(await tagsForItem(env.DB, id)).toHaveLength(50);
    // the edit form likewise, here a tag too long: refused on the form, the item's tags untouched
    const long = await post(`/items/${id}`, { ...base, tags: 'x'.repeat(101) }, cookie);
    expect(long.status).toBe(400);
    expect(await long.text()).toContain('role="alert"');
    expect(await tagsForItem(env.DB, id)).toHaveLength(50);
  });
});

describe('shelf table columns', () => {
  async function shelfHtml(libId: number, cookie: string): Promise<string> {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`http://nalanda.test/libraries/${libId}`, { headers: { cookie } }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res.text();
  }

  it('renders every column server-side, so hiding stays purely presentational', async () => {
    const { lib, cookie } = await seedSession();
    await post(
      '/items',
      {
        title: 'Finished Book',
        libraryId: String(lib.id),
        mediaType: 'book',
        status: 'completed',
        completedOn: '2025-06-15',
      },
      cookie,
    );

    const html = await shelfHtml(lib.id, cookie);
    // the whole point: nothing is omitted for a hidden column, so a reader with JS
    // off — or with storage unavailable — still gets the full table
    for (const col of ['type', 'year', 'completed', 'rating', 'status', 'holding', 'tags', 'acc']) {
      expect(html).toContain(`col-${col}`);
    }
    expect(html).toContain('2025-06-15'); // the sortable date is now actually visible
  });

  it('offers a Columns menu whose checkboxes never join the filter form', async () => {
    const { lib, cookie } = await seedSession();
    // a shelf with something on it: an empty shelf shows no toolbar at all
    await post('/items', { title: 'On the shelf', libraryId: String(lib.id), mediaType: 'book' }, cookie);
    const html = await shelfHtml(lib.id, cookie);

    expect(html).toContain('id="columns-menu"');
    const menu = html.slice(html.indexOf('id="columns-menu"'), html.indexOf('</details>', html.indexOf('id="columns-menu"')));
    expect(menu).toContain('data-col="completed"');
    // a `name` here would turn a display choice into a query parameter
    expect(menu).not.toContain('name=');
  });

  it('hides the Columns menu in covers view, where there is no table', async () => {
    const { lib, cookie } = await seedSession();
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`http://nalanda.test/libraries/${lib.id}?view=grid`, { headers: { cookie } }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(await res.text()).not.toContain('id="columns-menu"');
  });
});

describe('saving an item: all of it, or none of it', () => {
  // The item, its tags and its cover were separate steps. A failure partway saved an item without its tags (and
  // a second try saved it twice), stranded a new cover in the bucket, or — on an edit — had already deleted the
  // old cover the item still pointed at.
  afterEach(() => vi.unstubAllGlobals());
  const image = () => new Response(jpegBytes(2000), { headers: { 'content-type': 'image/jpeg' } });
  const covers = async () => new Set((await env.COVERS.list()).objects.map((o) => o.key));
  const added = async (before: Set<string>) => [...(await covers())].filter((k) => !before.has(k)).sort();
  const withBudget = (left: number) => ({ ...env, DB: budgeted(env.DB, { left }) }) as Bindings;
  const saved = (res: Response) => res.status === 302 && /^\/items\/\d+$/.test(res.headers.get('location') ?? '');
  const rows = async <T,>(q: string) => (await env.DB.prepare(q).all<T>()).results;

  it('creates an item with its tags and cover, or leaves nothing behind', async () => {
    expectOnlyBudgetErrors();
    const { lib, cookie } = await seedSession();
    vi.stubGlobal('fetch', async () => image());
    const before = await covers();
    const form = { title: 'Piranesi', libraryId: String(lib.id), mediaType: 'book', tags: 'fantasy, library', coverUrl: 'https://covers.example/p.jpg' };
    for (let left = 0; ; left++) {
      expect(left, 'never saved').toBeLessThan(20);
      const res = await post('/items', form, cookie, withBudget(left));
      const items = await rows<{ id: number; cover_key: string }>('SELECT id, cover_key FROM items');
      const links = (await rows('SELECT item_id FROM item_tags')).length;
      if (saved(res)) {
        expect(items).toHaveLength(1);
        expect(links).toBe(2);
        expect(await added(before)).toEqual([items[0]!.cover_key]);
        return;
      }
      expect({ items: items.length, links, covers: await added(before) }, `with room for ${left} queries`).toEqual({ items: 0, links: 0, covers: [] });
    }
  });

  it('edits an item, its tags and its cover together, never pointing at a cover that is gone', async () => {
    expectOnlyBudgetErrors();
    const { lib, cookie } = await seedSession();
    vi.stubGlobal('fetch', async () => image());
    const before = await covers();
    const created = await post('/items', { title: 'Old', libraryId: String(lib.id), mediaType: 'book', tags: 'old', coverUrl: 'https://covers.example/a.jpg' }, cookie);
    const id = Number(created.headers.get('location')!.match(/\d+/)![0]);
    const original = (await getItem(env.DB, id))!.coverKey!;
    const form = { title: 'New', libraryId: String(lib.id), mediaType: 'book', tags: 'new', coverUrl: 'https://covers.example/b.jpg' };
    for (let left = 0; ; left++) {
      expect(left, 'never saved').toBeLessThan(20);
      const res = await post(`/items/${id}`, form, cookie, withBudget(left));
      const item = (await getItem(env.DB, id))!;
      // whatever happened, the item's cover is in the bucket, and nothing else is left there
      expect(await added(before), `with room for ${left} queries`).toEqual([item.coverKey]);
      if (saved(res)) {
        expect({ title: item.title, tags: await tagsForItem(env.DB, id) }).toEqual({ title: 'New', tags: ['new'] });
        expect(item.coverKey).not.toBe(original);
        return;
      }
      expect({ title: item.title, tags: await tagsForItem(env.DB, id), cover: item.coverKey }).toEqual({ title: 'Old', tags: ['old'], cover: original });
    }
  });
});
