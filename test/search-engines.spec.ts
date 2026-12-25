// A household's library is never listed by a search engine (ARCH.md §16 #135): every answer the Worker gives says
// noindex — the sign-in page and a 404 as much as a share page — and the robots.txt it ships asks crawlers to stay out.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary, createShare } from '../src/db/queries';
import { newShareToken } from '../src/lib/share';
import robots from '../public/robots.txt?raw';
import { instanceA, sessionCookie } from './federation-helpers';

const app = instanceA(env);

describe('search engines', () => {
  it('are told noindex on every answer: signed out, signed in, a share page, a redirect, a missing page', async () => {
    const shelf = await createLibrary(env.DB, 'Front room');
    await createItem(env.DB, { libraryId: shelf.id, title: 'Dune', mediaType: 'book', copies: 1 });
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Our shelf', libraryId: shelf.id });
    const cookie = await sessionCookie('admin');

    for (const [path, status] of [['/login', 200], ['/', 302], ['/account', 302], [`/share/${share.token}`, 200], [`/share/${share.token}/feed.atom`, 200], ['/share/nothing-here', 404], ['/covers/00000000-0000-4000-8000-000000000000', 404], ['/no-such-page', 302]] as const) {
      const res = await app.get(path);
      expect(res.status, path).toBe(status);
      expect(res.headers.get('x-robots-tag'), path).toBe('noindex');
    }
    const home = await app.get('/', cookie);
    expect(home.status).toBe(200);
    expect(home.headers.get('x-robots-tag')).toBe('noindex');
  });

  it('are asked to stay out by the robots.txt the instance ships', () => {
    expect(robots.trim()).toBe('User-agent: *\nDisallow: /');
  });
});
