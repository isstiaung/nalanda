// A library behind Cloudflare Access (ARCH.md §16 #136) is gated but for the addresses runbooks/cloudflare-access.md
// lists. The app knows nothing of Access, so the list can only be kept right from here: every file a share page loads
// must be on it, or a visitor to a share link behind Access gets a page with no stylesheet, fonts or covers.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary, createShare } from '../src/db/queries';
import { newShareToken } from '../src/lib/share';
import runbook from '../runbooks/cloudflare-access.md?raw';
import { instanceA } from './federation-helpers';

const app = instanceA(env);

/** The addresses in the rows of one of the runbook's tables. */
function listed(heading: string): string[] {
  const section = runbook.split(`## ${heading}\n`)[1]?.split('\n## ')[0] ?? '';
  return [...section.matchAll(/^\| `(\/[^`]*)` \|/gm)].map((row) => row[1]!);
}

/** Whether Access leaves `path` open: a pattern ending in `/*` covers what is under it, never the address without it. */
const covers = (patterns: string[], path: string) => patterns.some((p) => (p.endsWith('/*') ? path.startsWith(p.slice(0, -1)) && path.length > p.length - 1 : path === p));

const open = listed('What stays open');
const optional = listed('Open only if you use it');

describe('the addresses a library behind Cloudflare Access leaves open', () => {
  it('are the runbook’s two tables: what a visitor needs, and what only some households use', () => {
    expect(open).toEqual(['/share/*', '/covers/*', '/fonts/*', '/app.css', '/covers.js', '/logo.svg', '/vendor/fonts/*', '/manifest.webmanifest', '/icons/*', '/robots.txt']);
    expect(optional).toEqual(['/federation/*', '/kosync/*', '/api/v1/*']);
  });

  it('cover every file and link a share page and a shared item’s page carry', async () => {
    const shelf = await createLibrary(env.DB, 'Front room');
    const item = await createItem(env.DB, { libraryId: shelf.id, title: 'Dune', mediaType: 'book', copies: 1 });
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Our shelf', libraryId: shelf.id });

    const seen = new Set<string>();
    for (const path of [`/share/${share.token}`, `/share/${share.token}/items/${item.id}`]) {
      const res = await app.get(path);
      expect(res.status, path).toBe(200);
      for (const [, local] of (await res.text()).matchAll(/(?:src|href)="(\/[^"#?]*)/g)) seen.add(local!);
    }
    expect([...seen]).toEqual(expect.arrayContaining(['/app.css', '/covers.js', '/logo.svg']));
    for (const local of seen) expect(covers(open, local), `${local} is on a share page but not on the runbook’s open list`).toBe(true);
  });

  it('cover every file the stylesheet names', async () => {
    const css = await (await env.ASSETS.fetch('https://library.test/app.css')).text();
    const named = [...css.matchAll(/url\(\s*['"]?(\/[^)'"?#]+)/g)].map((m) => m[1]!);
    expect(named.length).toBeGreaterThan(0);
    for (const local of named) expect(covers(open, local), local).toBe(true);
  });

  it('leave the sign-in page, the app’s own scripts and the bare address gated', () => {
    for (const gated of ['/', '/login', '/account', '/app.js', '/sw.js', '/share', '/join/abc', '/pair', '/recover']) expect(covers([...open, ...optional], gated), gated).toBe(false);
  });
});
