// A library behind Cloudflare Access (ARCH.md §16 #136) is gated but for the addresses runbooks/cloudflare-access.md
// lists. The app knows nothing of Access, so the list can only be kept right from here: every file a share page loads
// must be on it, or a visitor to a share link behind Access gets a page with no stylesheet, fonts or covers — and a
// signed-in page under an open address must be named for gating again, or it sits outside the gate.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary, createShare } from '../src/db/queries';
import app from '../src/index';
import { newShareToken } from '../src/lib/share';
import runbook from '../runbooks/cloudflare-access.md?raw';
import { A, instanceA, sessionCookie } from './federation-helpers';

const a = instanceA(env);

/** The addresses in the rows of one of the runbook's tables. */
function listed(heading: string): string[] {
  const section = runbook.split(`## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';
  return [...section.matchAll(/^\| `(\/[^`]*)` \|/gm)].map((row) => row[1]!);
}

/** Whether Access leaves `path` open. A pattern ending in `/*` covers what is under it, never the address without it;
 *  a name without one covers itself and what is written under it, as Cloudflare was seen to match. */
const covers = (patterns: string[], path: string) =>
  patterns.some((p) => (p.endsWith('/*') ? path.startsWith(p.slice(0, -1)) && path.length > p.length - 1 : path === p || path.startsWith(`${p}/`)));

const open = listed('What stays open');
const optional = listed('Open only if you use it');
const again = listed('Gate again');

/** The local files and links a page carries. */
async function named(path: string): Promise<string[]> {
  const res = await a.get(path);
  expect(res.status, path).toBe(200);
  return [...(await res.text()).matchAll(/(?:src|href)="(\/[^"#?]*)/g)].map((m) => m[1]!);
}

describe('the addresses a library behind Cloudflare Access leaves open', () => {
  it('are the runbook’s tables: what a visitor needs, what only some households use, and what is gated again', () => {
    expect(open).toEqual(['/share/*', '/covers/*', '/fonts/*', '/app.css', '/covers.js', '/logo.svg', '/vendor/fonts/*', '/manifest.webmanifest', '/icons/*', '/robots.txt']);
    expect(optional).toEqual(['/federation/*', '/.well-known/nalanda', '/connect', '/kosync/*', '/api/v1/*']);
    expect(again).toEqual(['/federation/export.json']);
  });

  it('cover every file and link on every page a share link has, its switched pages included', async () => {
    await env.DB.prepare(
      'INSERT INTO site_settings (id, reviews_on_shares, now_on_shares, year_on_shares, progress_on_shares) VALUES (1, 1, 1, 1, 1) ' +
        'ON CONFLICT(id) DO UPDATE SET reviews_on_shares = 1, now_on_shares = 1, year_on_shares = 1, progress_on_shares = 1',
    ).run();
    const shelf = await createLibrary(env.DB, 'Front room');
    const item = await createItem(env.DB, { libraryId: shelf.id, title: 'Dune', mediaType: 'book', copies: 1 });
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Our shelf', libraryId: shelf.id });

    const seen = new Set<string>();
    for (const page of ['', `/items/${item.id}`, '/reviews', '/now', '/year']) for (const local of await named(`/share/${share.token}${page}`)) seen.add(local);
    expect([...seen]).toEqual(expect.arrayContaining(['/app.css', '/covers.js', '/logo.svg']));
    for (const local of seen) expect(covers(open, local), `${local} is on a share page but not on the runbook’s open list`).toBe(true);
  });

  it('cover every file the stylesheet names', async () => {
    const css = await (await env.ASSETS.fetch('https://library.test/app.css')).text();
    const files = [...css.matchAll(/url\(\s*['"]?(\/[^)'"?#]+)/g)].map((m) => m[1]!);
    expect(files.length).toBeGreaterThan(0);
    for (const local of files) expect(covers(open, local), local).toBe(true);
  });

  it('leave the sign-in page, the app’s own scripts and the bare address gated', () => {
    for (const gated of ['/', '/login', '/account', '/app.js', '/sw.js', '/share', '/join/abc', '/pair', '/recover', '/shares', '/app.cssx']) expect(covers([...open, ...optional], gated), gated).toBe(false);
  });

  it('account for every address the app answers: open by the runbook, a sign-in door, or behind the sign-in', async () => {
    await sessionCookie('admin'); // with nobody yet, every page sends to /setup instead
    // What Access is put in front of: the pages and posts that sign a person in. Gated on purpose, so on no list.
    const doors = ['/login', '/setup', '/join/*', '/pair', '/recover', '/auth/*', '/passkey/*'];
    const listedOpen = [...open, ...optional];

    const unlisted: string[] = [];
    const signedInUnderOpen = new Set<string>();
    const asked = new Set<string>();
    for (const route of app.routes) {
      const path = route.path.replace(/:[^/]+/g, 'x').replace(/\*$/, 'x');
      const key = `${route.method} ${path}`;
      if (route.method === 'ALL' || asked.has(key)) continue;
      asked.add(key);
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`${A.url}${path}`, { method: route.method, headers: { origin: A.url }, redirect: 'manual' }), env, ctx);
      await waitOnExecutionContext(ctx);
      // Signed out, a signed-in page sends to the sign-in page; a public one answers for itself (a page, a 401, a 404).
      const signedIn = res.status === 302 && new URL(res.headers.get('location')!, A.url).pathname === '/login';
      if (signedIn && covers(listedOpen, path)) signedInUnderOpen.add(path);
      if (!signedIn && !covers(listedOpen, path) && !covers(doors, path)) unlisted.push(key);
    }
    expect(asked.size).toBeGreaterThan(200);
    expect(unlisted, 'answers a signed-out visitor, so the runbook must list it or it is a sign-in door').toEqual([]);
    expect([...signedInUnderOpen].sort(), 'signed-in pages under an open address: the runbook’s Gate again').toEqual([...again].sort());
  });
});
