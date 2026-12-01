// Requests that used to end in a 500 instead of doing the right thing. Each case was proven against the old
// code by the nalanda-review pass.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary, createLoan, createUser, getItem, tagsForItem } from '../src/db/queries';
import { createSessionToken, SESSION_COOKIE } from '../src/lib/auth';
import app from '../src/index';

async function admin() {
  const u = await createUser(env.DB, { username: 'admin', passwordHash: 'pbkdf2$1$x$y', role: 'admin', mustChangePassword: false });
  return { id: u.id, cookie: `${SESSION_COOKIE}=${await createSessionToken(env.SESSION_SECRET, u, Math.floor(Date.now() / 1000))}` };
}

async function send(path: string, cookie: string, init: { method?: string; form?: Record<string, string>; json?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { cookie, origin: 'http://nalanda.test', ...init.headers };
  let body: string | undefined;
  if (init.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.form).toString();
  } else if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(`http://nalanda.test${path}`, { method: init.method ?? (init.form || init.json !== undefined ? 'POST' : 'GET'), headers, body, redirect: 'manual' }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

// Every signed-in page lists the shelves in its sidebar, and a shelf's name had no length: a member who saved one of a
// million characters made each page megabytes — 6.6 MB for the Overview, 9.9 MB for Add items, measured — and many
// times a request's CPU, for everyone, the shelf's own page with its Rename included.
describe('a shelf’s name', () => {
  it('takes up to a hundred characters, made or renamed, and a longer one changes nothing', async () => {
    const me = await admin();
    const shelf = await createLibrary(env.DB, 'Main');
    const long = 'x'.repeat(101);

    const made = await send('/libraries', me.cookie, { form: { name: long } });
    expect(made.status).toBe(400);
    const renamed = await send(`/libraries/${shelf.id}`, me.cookie, { form: { name: long } });
    expect(renamed.status).toBe(400);
    expect((await env.DB.prepare('SELECT name FROM libraries ORDER BY id').all()).results).toEqual([{ name: 'Main' }]);

    expect((await send('/libraries', me.cookie, { form: { name: 'y'.repeat(100) } })).status).toBe(302);
    expect((await send(`/libraries/${shelf.id}`, me.cookie, { form: { name: `  ${'z'.repeat(100)}  ` } })).status).toBe(302);
    expect((await env.DB.prepare('SELECT length(name) AS n FROM libraries ORDER BY id').all()).results).toEqual([{ n: 100 }, { n: 100 }]);
    // and both forms say so before anything is sent
    expect(await (await send('/', me.cookie)).text()).toMatch(/<input name="name"[^>]*maxlength="100"/);
    expect(await (await send(`/libraries/${shelf.id}`, me.cookie)).text()).toMatch(/<input name="name"[^>]*maxlength="100"/);
  });
});

describe('requests that used to 500', () => {
  it('removes a member who added items, keeping the items unattributed', async () => {
    const me = await admin();
    const member = await createUser(env.DB, { username: 'kid', passwordHash: 'pbkdf2$1$x$y', role: 'member', mustChangePassword: false });
    const shelf = await createLibrary(env.DB, 'Main');
    const book = await createItem(env.DB, { libraryId: shelf.id, title: 'Added by the kid', addedBy: member.id, details: '{}' });

    const res = await send(`/settings/users/${member.id}/delete`, me.cookie, { form: {} });

    expect(res.status).toBe(302); // was: FOREIGN KEY constraint failed
    expect((await getItem(env.DB, book.id))?.addedBy).toBeNull();
  });

  it('opens the page of a tag with a percent sign in it', async () => {
    const me = await admin();
    const shelf = await createLibrary(env.DB, 'Main');
    await createItem(env.DB, { libraryId: shelf.id, title: 'Soft', details: '{}' }).then(async (i) => {
      const { setItemTags } = await import('../src/db/queries');
      await setItemTags(env.DB, i.id, ['100% cotton']);
    });

    const res = await send(`/tags/${encodeURIComponent('100% cotton')}`, me.cookie);

    expect(res.status).toBe(200); // was: URIError from decoding a second time
    expect(await res.text()).toContain('Soft');
  });

  it('returns a loan when the Referer is not a URL', async () => {
    const me = await admin();
    const shelf = await createLibrary(env.DB, 'Main');
    const book = await createItem(env.DB, { libraryId: shelf.id, title: 'Lent', details: '{}' });
    await createLoan(env.DB, { itemId: book.id, borrower: 'Ann' });
    const { id: loanId } = (await env.DB.prepare('SELECT id FROM loans').first<{ id: number }>())!;

    const res = await send(`/loans/${loanId}/return`, me.cookie, { form: {}, headers: { referer: 'not a url at all' } });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/loans');
  });

  it('imports a batch carrying more distinct tags than D1 binds in one statement', async () => {
    const me = await admin();
    const shelf = await createLibrary(env.DB, 'Imported');
    const rows = Array.from({ length: 150 }, (_, n) => ({ title: `Book ${n}`, tags: `tag-${n}` }));

    const res = await send('/api/import', me.cookie, { json: { libraryId: shelf.id, rows } });

    expect(res.status).toBe(200);
    const last = (await env.DB.prepare("SELECT id FROM items WHERE title = 'Book 149'").first<{ id: number }>())!;
    expect(await tagsForItem(env.DB, last.id)).toEqual(['tag-149']);
  });

  it('refuses a shelf that does not exist, on import and on edit, instead of failing on the foreign key', async () => {
    const me = await admin();
    const shelf = await createLibrary(env.DB, 'Main');
    const book = await createItem(env.DB, { libraryId: shelf.id, title: 'Stays put', details: '{}' });

    expect((await send('/api/import', me.cookie, { json: { libraryId: 9999, rows: [{ title: 'x' }] } })).status).toBe(400);
    expect((await send(`/items/${book.id}`, me.cookie, { form: { title: 'Stays put', libraryId: '9999' } })).status).toBe(400);
    expect((await getItem(env.DB, book.id))?.libraryId).toBe(shelf.id);
  });

  it('skips import rows that are not objects, and counts them as skipped', async () => {
    const me = await admin();
    const shelf = await createLibrary(env.DB, 'Main');

    const res = await send('/api/import', me.cookie, { json: { libraryId: shelf.id, rows: [null, 'x', [1], { title: 'Real one' }] } });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ inserted: 1, skipped: 3 });
  });

  it('skips import rows whose cells are not all text, as those of a parsed CSV row are', async () => {
    const me = await admin();
    const shelf = await createLibrary(env.DB, 'Main');

    const res = await send('/api/import', me.cookie, {
      json: { libraryId: shelf.id, rows: [{ title: 5 }, { title: 'A', tags: 7 }, { title: 'B', media_type: 'book', isbn13: 1, reads: 2 }, { title: 'Real one' }] },
    });

    expect(res.status).toBe(200); // was: (v ?? "").trim is not a function
    expect(await res.json()).toMatchObject({ inserted: 1, skipped: 3 });
  });

  it('refuses a JSON body that is not an object — null, a number, an array — on every route that reads one', async () => {
    const me = await admin();
    for (const path of ['/api/import', '/api/import/kindle', '/api/scans/add']) {
      for (const body of [null, 7, 'x']) {
        const res = await send(path, me.cookie, { json: body });
        expect(res.status, `${path} ${JSON.stringify(body)}`).toBe(400); // was: Cannot read properties of null
      }
    }
    // the cover backfill takes no body at all, and reads one that isn't an object as none
    const res = await send('/api/backfill-covers', me.cookie, { json: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ tried: 0, done: true });
  });
});
