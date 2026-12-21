// ARCH.md §16 #123: no POST reads a body without a ceiling. A public form — login, setup, pairing, a one-time link,
// recovery — reads sixteen kilobytes at most, counted as the bytes arrive (a chunked body declares no length), and is
// answered 413 past that before its handler runs: no D1 call, no PBKDF2. A signed-in request reads a megabyte of form,
// or eight of an upload or of JSON. And nobody signed out has a signed-in route read their body at all.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLibrary, createUser } from '../src/db/queries';
import type { Bindings } from '../src/env';
import app from '../src/index';
import { hashPassword, SESSION_COOKIE } from '../src/lib/auth';
import { FORM_BODY_BYTES, isPublicPost, JSON_BODY_BYTES, PUBLIC_BODY_BYTES, readLimited, signedInBodyBytes, UPLOAD_BODY_BYTES } from '../src/lib/body';
import { MAX_KOSYNC_BODY_BYTES } from '../src/lib/kosync';
import { watching, type Ran } from './d1-watch';
import { member, rows } from './member-helpers';

const ORIGIN = 'http://nalanda.test';

async function send(request: Request, bindings: Bindings = env as Bindings) {
  const ctx = createExecutionContext();
  const res = await app.fetch(request, bindings, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const formPost = (path: string, body: BodyInit, headers: Record<string, string> = {}) =>
  new Request(`${ORIGIN}${path}`, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded', 'cf-connecting-ip': '203.0.113.7', ...headers },
    body,
    redirect: 'manual',
    // a stream as a body is sent chunked: no Content-Length to check
    ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
  } as RequestInit);

/** `bytes` of body in chunks, with no length declared — and whether the reader gave up before the end. */
function chunked(bytes: number, chunk = 4096) {
  const state = { sent: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.sent >= bytes) return controller.close();
      const size = Math.min(chunk, bytes - state.sent);
      controller.enqueue(new Uint8Array(size).fill(97));
      state.sent += size;
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { stream, state };
}

afterEach(() => vi.restoreAllMocks());

describe('a public POST', () => {
  it('a megabyte posted to login is 413 — no attempt counted, no statement run, no password hashed', async () => {
    await createUser(env.DB, { username: 'asha', passwordHash: await hashPassword('correct horse'), role: 'admin', mustChangePassword: false });
    const derive = vi.spyOn(crypto.subtle, 'deriveBits');
    const ran: Ran[] = [];
    const bindings = { ...env, DB: watching(env.DB, (s) => ran.push(s)) } as Bindings;

    const res = await send(formPost('/auth/login', `username=asha&password=${'x'.repeat(1024 * 1024)}`), bindings);
    expect(res.status).toBe(413);
    expect(ran).toEqual([]);
    expect(derive).not.toHaveBeenCalled();
    expect(await rows('SELECT * FROM login_attempts')).toEqual([]);

    // the same with no length declared: counted as it arrives, and abandoned once it is past the ceiling
    const { stream, state } = chunked(1024 * 1024);
    const streamed = await send(formPost('/auth/login', stream), bindings);
    expect(streamed.status).toBe(413);
    expect(state.sent).toBeLessThan(64 * 1024);
    expect(ran).toEqual([]);
    expect(derive).not.toHaveBeenCalled();
    expect(await rows('SELECT * FROM login_attempts')).toEqual([]);

    // and a Content-Length that lies about a long body is not believed
    const lying = await send(formPost('/auth/login', chunked(200 * 1024).stream, { 'content-length': '20' }), bindings);
    expect(lying.status).toBe(413);
    expect(ran).toEqual([]);
  });

  it('an ordinary login still signs in, and a wrong password is still counted', async () => {
    await createUser(env.DB, { username: 'asha', passwordHash: await hashPassword('correct horse'), role: 'admin', mustChangePassword: false });
    const wrong = await send(formPost('/auth/login', 'username=asha&password=wrong'));
    expect(wrong.status).toBe(200); // the form again, with why
    expect(await rows('SELECT username FROM login_attempts')).toEqual([{ username: 'asha' }]);
    const right = await send(formPost('/auth/login', 'username=asha&password=correct+horse'));
    expect(right.status).toBe(302);
    expect(right.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
    // just under the ceiling is read and answered as a login
    const big = await send(formPost('/auth/login', `username=asha&password=${'x'.repeat(PUBLIC_BODY_BYTES - 100)}`));
    expect(big.status).toBe(200);
    expect(await big.text()).toContain('role="alert"');
  });

  it('every one of them stops at sixteen kilobytes', async () => {
    const paths = ['/auth/login', '/auth/logout', '/pair', '/pair/scan', '/pair/scan/status', '/recover', '/setup', '/join/some-token'];
    for (const path of paths) {
      expect(isPublicPost(path), path).toBe(true);
      const ran: Ran[] = [];
      const res = await send(formPost(path, `a=${'x'.repeat(PUBLIC_BODY_BYTES)}`), { ...env, DB: watching(env.DB, (s) => ran.push(s)) } as Bindings);
      expect(res.status, path).toBe(413);
      expect(ran, path).toEqual([]);
      expect((await send(formPost(path, chunked(PUBLIC_BODY_BYTES + 1).stream))).status, `${path}, chunked`).toBe(413);
    }
  });

  it('no POST route the app registers reads a large body from someone signed out', async () => {
    // Read off the app's own route table, so a POST added tomorrow is asked too. Signed out, twenty kilobytes: a
    // public form answers 413; everything behind the session is sent to sign in without its body being read. Anything
    // else is a public POST with no ceiling — name it in PUBLIC_POSTS (src/lib/body.ts). Connections' routes read
    // through readLimited with their own ceilings, and answer 404 here, where connections are off.
    await createUser(env.DB, { username: 'asha', passwordHash: 'pbkdf2$1$x$y', role: 'admin', mustChangePassword: false });
    const routes = [...new Set(app.routes.filter((r) => r.method === 'POST' && !r.path.includes('*')).map((r) => r.path))];
    expect(routes.length).toBeGreaterThan(80);
    let publicForms = 0;
    for (const route of routes) {
      const path = route.replace(/:[A-Za-z]+/g, '1');
      const { stream, state } = chunked(20 * 1024, 1024);
      const res = await send(formPost(path, stream));
      if (route.startsWith('/federation/')) {
        expect(res.status, route).toBe(404);
        continue;
      }
      // KOReader's sync (§16 #116) reads through readLimited with its own ceiling; its one POST, registration, is
      // refused without reading the body at all
      if (route.startsWith('/kosync/')) {
        expect(res.status, route).toBe(402);
        expect(state.sent, `${route} read a signed-out body`).toBeLessThanOrEqual(MAX_KOSYNC_BODY_BYTES + 2048);
        continue;
      }
      if (res.status === 413) {
        publicForms++;
        expect(isPublicPost(path), route).toBe(true);
        expect(state.sent, route).toBeLessThanOrEqual(PUBLIC_BODY_BYTES + 2048);
      } else {
        expect([302, 401], `${route} answered ${res.status} to a signed-out body of 20 KB`).toContain(res.status);
        expect(res.headers.get('location') ?? '/login', route).toBe('/login');
        expect(state.sent, `${route} read a signed-out body`).toBeLessThanOrEqual(2048);
      }
    }
    expect(publicForms).toBe(10);
  });
});

describe('a signed-in POST', () => {
  it('reads a megabyte of form, eight of an upload or of JSON — by what it says it carries', () => {
    expect(signedInBodyBytes('application/x-www-form-urlencoded')).toBe(FORM_BODY_BYTES);
    expect(signedInBodyBytes(undefined)).toBe(FORM_BODY_BYTES);
    expect(signedInBodyBytes('text/plain')).toBe(FORM_BODY_BYTES);
    expect(signedInBodyBytes('multipart/form-data; boundary=x')).toBe(UPLOAD_BODY_BYTES);
    expect(signedInBodyBytes('Application/JSON; charset=utf-8')).toBe(JSON_BODY_BYTES);
    expect([PUBLIC_BODY_BYTES, FORM_BODY_BYTES, UPLOAD_BODY_BYTES, JSON_BODY_BYTES]).toEqual([16 * 1024, 1024 * 1024, 8 * 1024 * 1024, 8 * 1024 * 1024]);
  });

  it('a form past a megabyte is 413 with nothing written; one under it reaches its handler', async () => {
    const asha = await member('asha', 'admin');
    const shelf = (await createLibrary(env.DB, 'Main')).id;
    const fields = `libraryId=${shelf}&mediaType=book&title=Big&notes=`;
    const over = await send(formPost('/items', fields + 'n'.repeat(FORM_BODY_BYTES), { cookie: asha.cookie }));
    expect(over.status).toBe(413);
    expect((await send(formPost('/items', chunked(FORM_BODY_BYTES + 1, 64 * 1024).stream, { cookie: asha.cookie }))).status).toBe(413);
    // under the ceiling the handler answers: here, that the notes are longer than notes may be
    const under = await send(formPost('/items', fields + 'n'.repeat(FORM_BODY_BYTES - 1024), { cookie: asha.cookie }));
    expect(under.status).toBe(400);
    expect(await under.text()).toContain('Notes too long');
    expect(await rows('SELECT id FROM items')).toEqual([]);
  });

  it('an import’s JSON batch past eight megabytes is 413; a multipart form is read past the form’s megabyte', async () => {
    const asha = await member('asha', 'admin');
    const shelf = (await createLibrary(env.DB, 'Main')).id;
    const json = (body: string) =>
      new Request(`${ORIGIN}/api/import`, { method: 'POST', headers: { origin: ORIGIN, cookie: asha.cookie, 'content-type': 'application/json' }, body });
    const huge = JSON.stringify({ libraryId: shelf, rows: [{ Title: 'x'.repeat(JSON_BODY_BYTES) }] });
    expect((await send(json(huge))).status).toBe(413);
    // two megabytes of JSON is a batch like any other: read, and its over-long row left out
    const res = await send(json(JSON.stringify({ libraryId: shelf, rows: [{ Title: 'x'.repeat(2 * 1024 * 1024) }, { Title: 'Fine' }] })));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ inserted: 1, skipped: 1, tooLong: [{ reason: 'a title longer than 500 characters', rows: 1 }] });

    const upload = new FormData();
    upload.set('libraryId', String(shelf));
    upload.set('title', 'With a big field');
    upload.set('notes', 'n'.repeat(2 * 1024 * 1024));
    const multipart = await send(new Request(`${ORIGIN}/items`, { method: 'POST', headers: { origin: ORIGIN, cookie: asha.cookie }, body: upload, redirect: 'manual' }));
    expect(multipart.status).toBe(400); // read whole, and refused for the notes' length — not for the body's
  });
});

describe('readLimited', () => {
  it('returns the bytes up to the ceiling, null past it, and cancels what it won’t read', async () => {
    const message = (body: ReadableStream<Uint8Array> | null, length?: number) => ({ headers: new Headers(length === undefined ? {} : { 'content-length': String(length) }), body });
    expect(await readLimited(message(null), 10)).toEqual(new Uint8Array());
    expect((await readLimited(message(chunked(100).stream), 100))!.byteLength).toBe(100);
    const over = chunked(101);
    expect(await readLimited(message(over.stream), 100)).toBeNull();
    expect(over.state.cancelled).toBe(true);
    const declared = chunked(50);
    expect(await readLimited(message(declared.stream, 5000), 100)).toBeNull();
    expect(declared.state.cancelled).toBe(true); // refused on what it declares, the stream let go
  });
});
