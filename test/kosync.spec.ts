// KOReader's progress sync (ARCH.md §16 #116): Nalanda as a kosync server under /kosync. The protocol end to end as a
// device speaks it — x-auth-user and x-auth-key (the MD5 of the password), JSON bodies — and the member's side on
// Account: a device made and revoked, a reported book linked to a book of the library, and a page recorded on the
// member's own read, forwards only and once a day.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeRead, createKosyncDevice, createShare, createUser, deleteUser, KOSYNC_THROTTLE_SQL, kosyncProgress, kosyncReport, updateSiteSettings } from '../src/db/queries';
import { createSessionToken, SESSION_COOKIE } from '../src/lib/auth';
import { hashSyncKey, KOSYNC_ADDRESS_LIMIT, KOSYNC_CEILING, KOSYNC_NAME_LIMIT, MAX_KOSYNC_DOCUMENTS, md5Hex, pageOf, parseReport, syncUsername } from '../src/lib/kosync';
import { newShareToken } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import app from '../src/index';
import { as, book, member, type Member, rows } from './member-helpers';

const ORIGIN = 'http://nalanda.test';

type Device = { username: string; password: string; key: string };

/** Adds a KOReader device on Account, as the member would, and reads the three things it shows once. */
async function addDevice(who: Member, name = 'Kobo'): Promise<Device> {
  const res = await as(who, '/account/koreader', { body: { name } });
  expect(res.status).toBe(200);
  const html = await res.text();
  const codes = [...html.matchAll(/<code class="mono break-anywhere token-secret">([^<]+)<\/code>/g)].map((m) => m[1]!);
  expect(codes).toHaveLength(3);
  expect(codes[0]).toBe(`${ORIGIN}/kosync`);
  return { username: codes[1]!, password: codes[2]!, key: await md5Hex(codes[2]!) };
}

/** A request as KOReader sends it. */
async function sync(
  method: string,
  path: string,
  opts: { device?: Device | { username: string; key: string } | null; body?: unknown; raw?: string; ip?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers: Record<string, string> = { accept: 'application/vnd.koreader.v1+json', ...opts.headers };
  if (opts.device) {
    headers['x-auth-user'] = opts.device.username;
    headers['x-auth-key'] = opts.device.key;
  }
  if (opts.ip) headers['cf-connecting-ip'] = opts.ip;
  let body: string | undefined;
  if (opts.raw !== undefined) body = opts.raw;
  else if (opts.body !== undefined) body = JSON.stringify(opts.body);
  if (body !== undefined) headers['content-type'] = 'application/json';
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, { method, headers, body, redirect: 'manual' }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const report = (document: string, percentage: number, extra: Record<string, unknown> = {}) => ({
  document,
  progress: '/body/DocFragment[12]/body/p[3]/text().0',
  percentage,
  device: 'Kobo_libra_2',
  device_id: 'ABCDEF0123',
  ...extra,
});

const put = (device: Device | { username: string; key: string } | null, body: unknown, ip?: string) => sync('PUT', '/kosync/syncs/progress', { device, body, ip });

/** The reported book's row for a member, by the document hash. */
const docRow = async (who: Member, document: string) =>
  (await rows<{ id: number; itemId: number | null; percentage: number; progress: string; dismissed: number }>(
    'SELECT id, item_id AS itemId, percentage, progress, dismissed FROM kosync_documents WHERE user_id = ?1 AND document = ?2',
    who.id,
    document,
  ))[0];

const pagesOf = (itemId: number) =>
  rows<{ id: number; page: number; addedBy: number | null; readId: number | null; at: string }>(
    'SELECT id, page, added_by AS addedBy, read_id AS readId, at FROM reading_progress WHERE item_id = ?1 ORDER BY id',
    itemId,
  );

const DOC = 'a3f1c0de5b2e4f6a8b9c0d1e2f3a4b5c';
const DOC2 = 'b3f1c0de5b2e4f6a8b9c0d1e2f3a4b5c';

beforeEach(() => clearSharePageCache());
afterEach(() => clearSharePageCache());

describe('the pure parts', () => {
  it('turns a fraction into a page: rounded, inside the book, nothing under half a page or with no page count', () => {
    expect(pageOf(0.5, 300)).toBe(150);
    expect(pageOf(0.4166, 300)).toBe(125); // 124.98
    expect(pageOf(0.4183, 300)).toBe(125); // 125.49
    expect(pageOf(0.4184, 300)).toBe(126); // 125.52
    expect(pageOf(1, 300)).toBe(300);
    expect(pageOf(1.7, 300)).toBe(300);
    expect(pageOf(0.001, 300)).toBeNull(); // 0.3 of a page: only just opened
    expect(pageOf(0.002, 300)).toBe(1);
    expect(pageOf(-1, 300)).toBeNull();
    expect(pageOf(0.5, null)).toBeNull();
    expect(pageOf(0.5, 0)).toBeNull();
    expect(pageOf(Number.NaN, 300)).toBeNull();
  });

  it('reads a report liberally, and refuses what it cannot keep', () => {
    expect(parseReport(report(DOC, 0.25))).toEqual({ document: DOC, progress: '/body/DocFragment[12]/body/p[3]/text().0', percentage: 0.25, device: 'Kobo_libra_2', deviceId: 'ABCDEF0123' });
    expect(parseReport(report(DOC, '0.25' as unknown as number))).toMatchObject({ percentage: 0.25 });
    expect(parseReport(report(DOC, 0.25, { progress: 42 }))).toMatchObject({ progress: '42' }); // a PDF's page number
    expect(parseReport(report(DOC, 1.5))).toMatchObject({ percentage: 1 });
    expect(parseReport(report(DOC, 0.25, { device_id: 'bad id!' }))).toMatchObject({ deviceId: '' });
    expect(parseReport(report(DOC, 0.25, { device: 'Kobo‮libra\u0000' }))).toMatchObject({ device: 'Kobo libra' });
    expect(parseReport(report('', 0.2))).toBe('document');
    expect(parseReport(report('has:colon', 0.2))).toBe('document');
    expect(parseReport({ ...report(DOC, 0.2), document: 7 })).toBe('document');
    expect(parseReport(report(DOC, Number.NaN))).toBe('fields');
    expect(parseReport({ document: DOC, percentage: 0.2, device: 'x' })).toBe('fields');
    expect(parseReport(report(DOC, 0.2, { progress: 'x'.repeat(2000) }))).toBe('fields');
    expect(parseReport(null)).toBe('fields');
    expect(parseReport([1, 2])).toBe('fields');
    expect(syncUsername('  AbC  ')).toBe('abc');
  });
});

describe('the protocol', () => {
  it('answers a device end to end: health, login, a report kept, and handed to a second device', async () => {
    const asha = await member('asha');
    const health = await sync('GET', '/kosync/healthcheck');
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ state: 'OK' });

    const kobo = await addDevice(asha, 'Kobo');
    const phone = await addDevice(asha, 'Phone');
    const auth = await sync('GET', '/kosync/users/auth', { device: kobo });
    expect(auth.status).toBe(200);
    expect(auth.headers.get('content-type')).toMatch(/^application\/json/);
    expect(auth.headers.get('cache-control')).toBe('no-store');
    expect(auth.headers.get('content-security-policy')).toMatch(/default-src 'none'/);
    expect(await auth.json()).toEqual({ authorized: 'OK' });

    // nothing yet: an empty object, as the reference server answers
    const none = await sync('GET', `/kosync/syncs/progress/${DOC}`, { device: phone });
    expect(none.status).toBe(200);
    expect(await none.json()).toEqual({});

    const before = Math.floor(Date.now() / 1000);
    const res = await put(kobo, report(DOC, 0.4123));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { document: string; timestamp: number };
    expect(body.document).toBe(DOC);
    expect(body.timestamp).toBeGreaterThanOrEqual(before);

    const got = await sync('GET', `/kosync/syncs/progress/${DOC}`, { device: phone });
    expect(await got.json()).toEqual({
      document: DOC,
      percentage: 0.4123,
      progress: '/body/DocFragment[12]/body/p[3]/text().0',
      device: 'Kobo_libra_2',
      device_id: 'ABCDEF0123',
      timestamp: body.timestamp,
    });
    // the device's "last synced" moved — by the PUT, at most daily
    expect((await rows<{ lastSeenAt: string | null }>('SELECT last_seen_at AS lastSeenAt FROM kosync_devices WHERE username = ?1', kobo.username))[0]!.lastSeenAt).not.toBeNull();
    expect((await rows<{ lastSeenAt: string | null }>('SELECT last_seen_at AS lastSeenAt FROM kosync_devices WHERE username = ?1', phone.username))[0]!.lastSeenAt).toBeNull();
  });

  it('refuses registration from the device, always, as the reference server does with it switched off', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    for (const device of [null, kobo]) {
      const res = await sync('POST', '/kosync/users/create', { device, body: { username: 'someone', password: await md5Hex('pw') } });
      expect(res.status).toBe(402);
      expect(await res.json()).toMatchObject({ code: 2005 });
    }
    expect(await rows('SELECT id FROM kosync_devices')).toHaveLength(1);
  });

  it('answers a wrong key and an unknown username alike, and a revoked device as a wrong key', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    const wrong = await sync('GET', '/kosync/users/auth', { device: { username: kobo.username, key: await md5Hex('not it') } });
    const unknown = await sync('GET', '/kosync/users/auth', { device: { username: 'nobodyhere', key: kobo.key } });
    const malformed = await sync('GET', '/kosync/users/auth', { device: { username: kobo.username, key: 'not-hex' } });
    const bare = await sync('GET', '/kosync/users/auth');
    for (const r of [wrong, unknown, malformed, bare]) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ code: 2001, message: 'Unauthorized' });
    }
    // the key is the MD5 hex in either case
    expect((await sync('GET', '/kosync/users/auth', { device: { username: kobo.username.toUpperCase(), key: kobo.key.toUpperCase() } })).status).toBe(200);

    const [{ id }] = (await rows<{ id: number }>('SELECT id FROM kosync_devices')) as [{ id: number }];
    const revoke = await as(asha, `/account/koreader/${id}/revoke`, { body: {} });
    expect(revoke.status).toBe(302);
    expect((await sync('GET', '/kosync/users/auth', { device: kobo })).status).toBe(401);
    expect((await put(kobo, report(DOC, 0.5))).status).toBe(401);
    expect(await rows('SELECT id FROM kosync_documents')).toHaveLength(0);
  });

  it('keeps the password nowhere: the row holds the SHA-256 of its MD5, and the page shows it once', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    const [row] = await rows<{ keyHash: string; sessionKey: string }>('SELECT key_hash AS keyHash, session_key AS sessionKey FROM kosync_devices');
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(kobo.key)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(row!.keyHash).toBe(sha);
    expect(row!.sessionKey).toBe(asha.sessionKey);
    expect(JSON.stringify(await rows('SELECT * FROM kosync_devices'))).not.toContain(kobo.password);
    expect(JSON.stringify(await rows('SELECT * FROM kosync_devices'))).not.toContain(kobo.key);
    const again = await (await as(asha, '/account')).text();
    expect(again).toContain(kobo.username);
    expect(again).not.toContain(kobo.password);
    expect(again).toContain('free reading software for Kobo, Kindle and PocketBook');
  });

  it('never answers 500 on a malformed request, and checks who asks before the body', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    const cases: Array<[string | undefined, number, number]> = [
      ['not json', 403, 2003],
      ['[1,2,3]', 403, 2003],
      ['null', 403, 2003],
      ['"a string"', 403, 2003],
      [JSON.stringify({ percentage: 0.5, progress: 'x', device: 'y' }), 403, 2004],
      [JSON.stringify({ document: DOC }), 403, 2003],
      [JSON.stringify({ document: DOC, percentage: 'lots', progress: 'x', device: 'y' }), 403, 2003],
      ['', 403, 2003],
      [JSON.stringify({ document: DOC, padding: 'x'.repeat(10_000) }), 413, 2003],
    ];
    for (const [raw, status, code] of cases) {
      const res = await sync('PUT', '/kosync/syncs/progress', { device: kobo, raw });
      expect(res.status, raw?.slice(0, 40)).toBe(status);
      expect(await res.json()).toMatchObject({ code });
    }
    // a bad body from someone who didn't sign in is a 401, and counted
    expect((await sync('PUT', '/kosync/syncs/progress', { device: { username: kobo.username, key: await md5Hex('x') }, raw: 'not json' })).status).toBe(401);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(1);
    // a document that is no key, on a GET
    expect((await sync('GET', '/kosync/syncs/progress/has:colon', { device: kobo })).status).toBe(403);
    // and anything else under the prefix is a 404, in JSON
    for (const [method, path] of [['GET', '/kosync'], ['GET', '/kosync/'], ['GET', '/kosync/users'], ['DELETE', '/kosync/syncs/progress'], ['OPTIONS', '/kosync/syncs/progress'], ['POST', '/kosync/syncs/progress']] as const) {
      const res = await sync(method, path, { device: kobo });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
  });
});

describe('a server typed with a slash at the end', () => {
  it('is answered as if the slashes were one', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha, 'Kobo');
    expect((await sync('GET', '/kosync//healthcheck')).status).toBe(200);
    expect((await sync('GET', '/kosync//users/auth', { device: kobo })).status).toBe(200);
    expect((await sync('PUT', '/kosync//syncs/progress', { device: kobo, body: report('d'.repeat(32), 0.25) })).status).toBe(200);
    const back = await sync('GET', `/kosync//syncs/progress/${'d'.repeat(32)}`, { device: kobo });
    expect(back.status).toBe(200);
    expect((await back.json()) as Record<string, unknown>).toMatchObject({ document: 'd'.repeat(32), percentage: 0.25 });
    // still a 404 where there is no such route, and never a way out of the prefix
    expect((await sync('GET', '/kosync//nothing-here')).status).toBe(404);
    expect((await sync('GET', '/kosync//..//account', { device: kobo })).status).toBe(404);
  });
});

describe('a session cookie', () => {
  it('signs nobody in under /kosync, and nothing there is a page of the app', async () => {
    const asha = await member('asha');
    await addDevice(asha);
    for (const path of ['/kosync/users/auth', `/kosync/syncs/progress/${DOC}`, '/kosync/anything', '/kosync']) {
      const res = await as(asha, path);
      expect(res.status, path).toBeGreaterThanOrEqual(401);
      expect(res.headers.get('content-type'), path).toMatch(/^application\/json/);
      expect(res.headers.get('location'), path).toBeNull();
    }
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`${ORIGIN}/kosync/syncs/progress`, { method: 'PUT', headers: { cookie: asha.cookie, 'content-type': 'application/json' }, body: JSON.stringify(report(DOC, 0.5)) }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(401);
    expect(await rows('SELECT id FROM kosync_documents')).toHaveLength(0);
  });

  it('achieves nothing in a cross-site form post to /kosync, which skips the Origin check and needs no cookie', async () => {
    const asha = await member('asha', 'admin');
    await addDevice(asha);
    const before = await rows('SELECT * FROM kosync_attempts');
    for (const path of ['/kosync/users/create', '/kosync/syncs/progress', '/kosync/users/auth']) {
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request(`${ORIGIN}${path}`, {
          method: 'POST',
          headers: { cookie: asha.cookie, 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
          body: `document=${DOC}&percentage=0.5&progress=x&device=y`,
        }),
        env,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      expect(res.status, path).toBeGreaterThanOrEqual(400);
      expect(res.headers.get('set-cookie'), path).toBeNull();
    }
    expect(await rows('SELECT id FROM kosync_devices')).toHaveLength(1);
    expect(await rows('SELECT id FROM kosync_documents')).toHaveLength(0);
    expect(await rows('SELECT * FROM kosync_attempts')).toEqual(before);
    // while the rest of the app still refuses a cross-site post
    const ctx = createExecutionContext();
    const other = await app.fetch(
      new Request(`${ORIGIN}/account/koreader`, { method: 'POST', headers: { cookie: asha.cookie, 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'cross-site' }, body: 'name=x' }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(other.status).toBe(403);
  });
});

describe('the throttle', () => {
  it('counts a failed PUT by sync username, refuses that username past its limit — right key or not — and a GET counts nothing', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    const wrong = { username: kobo.username, key: await md5Hex('guess') };
    // failed GETs: answered 401, written nowhere (a GET never writes, §16 #120)
    for (let i = 0; i < 10; i++) expect((await sync('GET', '/kosync/users/auth', { device: wrong })).status).toBe(401);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(0);
    for (let i = 0; i < KOSYNC_NAME_LIMIT; i++) expect((await put(wrong, report(DOC, 0.5), `198.51.100.${i}`)).status).toBe(401);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(KOSYNC_NAME_LIMIT);
    // the username is locked, from any address, for the right key too — and a GET reads the lock
    const locked = await put(kobo, report(DOC, 0.5), '203.0.113.50');
    expect(locked.status).toBe(429);
    expect(await locked.json()).toMatchObject({ code: 2429 });
    expect((await sync('GET', '/kosync/users/auth', { device: kobo })).status).toBe(429);
    expect((await put(wrong, report(DOC, 0.5))).status).toBe(429);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(KOSYNC_NAME_LIMIT); // a refused one writes nothing
    // never the login throttle: no row there, so neither its ceiling nor the member's account is touched
    expect(await rows('SELECT * FROM login_attempts')).toHaveLength(0);
    // the window over, the device syncs again
    await env.DB.prepare("UPDATE kosync_attempts SET attempted_at = datetime('now', '-61 minutes')").run();
    expect((await put(kobo, report(DOC, 0.5))).status).toBe(200);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(0); // pruned in that batch
  });

  it('counts an address by itself — an IPv6 address by its /64 — and stops recording at the ceiling, while a right key still syncs', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    for (let i = 0; i < KOSYNC_ADDRESS_LIMIT; i++) {
      expect((await put({ username: `madeup${i}`, key: await md5Hex('x') }, report(DOC, 0.5), `2001:db8:1:2:${i}::1`)).status).toBe(401);
    }
    expect((await put(kobo, report(DOC, 0.5), '2001:db8:1:2:ffff::9')).status).toBe(429); // the same /64
    expect((await put(kobo, report(DOC, 0.5), '2001:db8:1:3::9')).status).toBe(200); // the next one
    // up to the instance's ceiling, from addresses and names to spare
    for (let i = KOSYNC_ADDRESS_LIMIT; i < KOSYNC_CEILING + 5; i++) await put({ username: `madeup${i}`, key: await md5Hex('x') }, report(DOC, 0.5), `192.0.2.${i}`);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(KOSYNC_CEILING);
    const past = await put({ username: 'another', key: await md5Hex('x') }, report(DOC, 0.5), '192.0.2.200');
    expect(past.status).toBe(429);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(KOSYNC_CEILING);
    // a device whose key is right is no failure, and passes the ceiling: a stranger can't stop a household's sync
    expect((await put(kobo, report(DOC, 0.6), '192.0.2.201')).status).toBe(200);
    expect((await sync('GET', `/kosync/syncs/progress/${DOC}`, { device: kobo, ip: '192.0.2.202' })).status).toBe(200);
  });

  it('costs a stranger few rows: a failed GET reads none of the window, a failed PUT one read of it, however full', async () => {
    const asha = await member('asha');
    const key = await md5Hex('pw');
    await createKosyncDevice(env.DB, { id: asha.id, sessionKey: asha.sessionKey }, 'Kobo', 'kobo1', await hashSyncKey(key));
    const read: number[] = [];
    const counted = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await env.DB.batch(statements);
        read.push(results.reduce((n, r) => n + r.meta.rows_read, 0));
        return results;
      },
    } as unknown as D1Database;
    const body = { document: DOC, progress: 'p', percentage: 0.5, device: 'Kobo', deviceId: '' };
    const stranger = (i: number) => ({ username: `madeup${i}`, keyHash: 'nothing', address: `192.0.2.${i}` });
    for (let i = 0; i < KOSYNC_CEILING + 10; i++) await kosyncReport(counted, stranger(i), body, 1);
    expect(await rows('SELECT * FROM kosync_attempts')).toHaveLength(KOSYNC_CEILING);
    // the window full: a failed PUT reads it once to count, and little else (measured 43)
    expect(read.at(-1)).toBeLessThanOrEqual(KOSYNC_CEILING + 20);
    await kosyncProgress(counted, stranger(99), DOC);
    expect(read.at(-1)).toBeLessThanOrEqual(2); // measured 0
    // and the device itself still syncs
    expect((await kosyncReport(counted, { username: 'kobo1', keyHash: await hashSyncKey(key), address: '198.51.100.1' }, body, 1)).auth.is).toBe('ok');
  });

  it('reads one index, by its range, in every statement on kosync_attempts — never a scan, never INDEXED BY', async () => {
    const binds = ['someone', 'hash', '192.0.2.1', '-60 minutes', 5, 20, 30];
    for (const [name, sql] of Object.entries(KOSYNC_THROTTLE_SQL)) {
      expect(sql).not.toMatch(/INDEXED BY/i);
      const highest = Math.max(0, ...[...sql.matchAll(/\?(\d+)/g)].map((m) => Number(m[1])));
      const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds.slice(0, highest)).all<{ detail: string }>()).results.map((r) => r.detail);
      const onTable = plan.filter((d) => /\bkosync_attempts\b|^(SEARCH|SCAN) t\b/.test(d)); // `t`: the table, in a device's own counts
      expect(onTable.length, `${name}: ${plan.join(' | ')}`).toBeGreaterThan(0);
      for (const detail of onTable) expect(detail, `${name}: ${plan.join(' | ')}`).toMatch(/^SEARCH .*USING (COVERING )?INDEX idx_kosync_attempts_at \(attempted_at[<>]\?\)/);
      for (const detail of plan.filter((d) => /kosync_devices/.test(d))) expect(detail, name).toMatch(/^SEARCH /);
    }
  });
});

describe('a reported book', () => {
  it('is the member’s alone: another member’s device gets nothing of it, and nobody else can link, dismiss or see it', async () => {
    const asha = await member('asha');
    const ravi = await member('ravi', 'admin');
    const ashas = await addDevice(asha);
    const ravis = await addDevice(ravi);
    await put(ashas, report(DOC, 0.33));
    expect(await (await sync('GET', `/kosync/syncs/progress/${DOC}`, { device: ravis })).json()).toEqual({});
    const row = (await docRow(asha, DOC))!;
    const b = await book(asha);
    // an admin is no exception: it is the member's own
    expect((await as(ravi, `/account/koreader/documents/${row.id}`)).headers.get('location')).toBe('/account?koreader=gone#koreader-books');
    expect((await as(ravi, `/account/koreader/documents/${row.id}/link`, { body: { item: String(b.id) } })).headers.get('location')).toContain('koreader=gone');
    await as(ravi, `/account/koreader/documents/${row.id}/dismiss`, { body: {} });
    expect(await docRow(asha, DOC)).toMatchObject({ itemId: null, dismissed: 0 });
    expect(await (await as(ravi, '/account')).text()).not.toContain('33%');
    expect(await (await as(asha, '/account')).text()).toContain('33%');
  });

  it('is kept up to MAX_KOSYNC_DOCUMENTS a member: a new one takes the place of the unlinked one synced longest ago', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    const b = await book(asha);
    // a full list, the oldest linked: it is never the one to go
    const values = Array.from({ length: MAX_KOSYNC_DOCUMENTS }, (_, i) => `(${asha.id}, '${asha.sessionKey}', 'doc${i}', 'p', 0.1, 'Kobo', ${1000 + i}, ${i === 0 ? b.id : 'NULL'})`);
    await env.DB.prepare(`INSERT INTO kosync_documents (user_id, session_key, document, progress, percentage, device, synced_at, item_id) VALUES ${values.join(', ')}`).run();
    expect((await put(kobo, report(DOC, 0.2))).status).toBe(200);
    const docs = (await rows<{ document: string }>('SELECT document FROM kosync_documents WHERE user_id = ?1', asha.id)).map((d) => d.document);
    expect(docs).toHaveLength(MAX_KOSYNC_DOCUMENTS);
    expect(docs).toContain(DOC);
    expect(docs).toContain('doc0'); // linked: kept
    expect(docs).not.toContain('doc1'); // the unlinked one synced longest ago
    // a known one is updated in place, nothing evicted
    expect((await put(kobo, report('doc5', 0.9))).status).toBe(200);
    expect(await rows('SELECT id FROM kosync_documents WHERE user_id = ?1', asha.id)).toHaveLength(MAX_KOSYNC_DOCUMENTS);
    expect((await docRow(asha, 'doc5'))!.percentage).toBe(0.9);
    // every one linked: a new one is answered, and not kept
    await env.DB.prepare('UPDATE kosync_documents SET item_id = ?1 WHERE user_id = ?2').bind(b.id, asha.id).run();
    expect((await put(kobo, report(DOC2, 0.2))).status).toBe(200);
    expect(await docRow(asha, DOC2)).toBeUndefined();
  });

  it('is listed on Account, set aside as not in this library, and listed again', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    await put(kobo, report(DOC, 0.41));
    let page = await (await as(asha, '/account')).text();
    expect(page).toContain('Books on your KOReader');
    expect(page).toContain('A book on Kobo_libra_2, 41% through');
    const { id } = (await docRow(asha, DOC))!;
    expect((await as(asha, `/account/koreader/documents/${id}/dismiss`, { body: {} })).status).toBe(302);
    page = await (await as(asha, '/account')).text();
    expect(page).not.toContain('41% through');
    expect(page).toContain('1 book set aside');
    // dismissed, it still syncs between the member's devices
    expect(await (await sync('GET', `/kosync/syncs/progress/${DOC}`, { device: kobo })).json()).toMatchObject({ percentage: 0.41 });
    await as(asha, '/account/koreader/documents/restore', { body: {} });
    expect(await (await as(asha, '/account')).text()).toContain('41% through');
  });
});

describe('a linked book', () => {
  async function linked(length: number | null = 300, name = 'asha') {
    const asha = await member(name);
    const kobo = await addDevice(asha);
    const b = await book(asha, { title: 'The Left Hand of Darkness', length });
    expect((await put(kobo, report(DOC, 0.1))).status).toBe(200);
    const { id } = (await docRow(asha, DOC))!;
    // the picker: the library's own search, books only
    const picker = await (await as(asha, `/account/koreader/documents/${id}?q=darkness`)).text();
    expect(picker).toContain('The Left Hand of Darkness');
    expect(picker).toContain('10% through');
    const res = await as(asha, `/account/koreader/documents/${id}/link`, { body: { item: String(b.id) } });
    expect(res.headers.get('location')).toBe('/account?koreader=linked#koreader-books');
    return { asha, kobo, b, id };
  }

  it('records a page on the member’s own read — a first read, opened today, for someone with none — and only forwards', async () => {
    const { asha, kobo, b } = await linked();
    expect(await pagesOf(b.id)).toHaveLength(0); // linking writes no page: the next sync does
    expect((await put(kobo, report(DOC, 0.5))).status).toBe(200);
    const today = new Date().toISOString().slice(0, 10);
    const reads = await rows<{ readerId: number; status: string; beganOn: string }>('SELECT reader_id AS readerId, status, began_on AS beganOn FROM reads WHERE item_id = ?1', b.id);
    expect(reads).toEqual([{ readerId: asha.id, status: 'in_progress', beganOn: today }]);
    expect((await pagesOf(b.id)).map((p) => [p.page, p.addedBy])).toEqual([[150, asha.id]]);
    expect((await rows<{ progressPage: number }>('SELECT progress_page AS progressPage FROM items WHERE id = ?1', b.id))[0]!.progressPage).toBe(150);
    // lower: kept for the other device, no page written
    expect((await put(kobo, report(DOC, 0.3))).status).toBe(200);
    expect((await pagesOf(b.id)).map((p) => p.page)).toEqual([150]);
    expect((await docRow(asha, DOC))!.percentage).toBe(0.3);
  });

  it('keeps one entry a book a day: the day’s next sync moves it on; a page typed meanwhile is not overwritten', async () => {
    const { asha, kobo, b } = await linked();
    await put(kobo, report(DOC, 0.2));
    await put(kobo, report(DOC, 0.25));
    await put(kobo, report(DOC, 0.3));
    expect((await pagesOf(b.id)).map((p) => p.page)).toEqual([90]);
    // a page typed in the app after it: the device's next, higher page is a new entry, never an edit of the typed one
    expect((await as(asha, `/items/${b.id}/progress`, { body: { page: '100' } })).status).toBeLessThan(400);
    expect((await pagesOf(b.id)).map((p) => p.page)).toEqual([90, 100]);
    await put(kobo, report(DOC, 0.4));
    expect((await pagesOf(b.id)).map((p) => p.page)).toEqual([90, 100, 120]);
    await put(kobo, report(DOC, 0.45));
    expect((await pagesOf(b.id)).map((p) => p.page)).toEqual([90, 100, 135]);
    // yesterday's entry is yesterday's: today's first sync adds one
    await env.DB.prepare("UPDATE reading_progress SET at = datetime('now', '-1 day') WHERE item_id = ?1").bind(b.id).run();
    await put(kobo, report(DOC, 0.5));
    expect((await pagesOf(b.id)).map((p) => p.page)).toEqual([90, 100, 135, 150]);
    expect((await rows<{ progressPage: number }>('SELECT progress_page AS progressPage FROM items WHERE id = ?1', b.id))[0]!.progressPage).toBe(150);
  });

  it('writes nothing for a book the member finished and has not opened again, nor for one with no page count', async () => {
    const { asha, kobo, b } = await linked();
    await put(kobo, report(DOC, 0.2));
    const [{ id: readId }] = (await rows<{ id: number }>('SELECT id FROM reads WHERE item_id = ?1 AND reader_id = ?2', b.id, asha.id)) as [{ id: number }];
    await closeRead(env.DB, b.id, readId, 'completed', new Date().toISOString().slice(0, 10), { id: asha.id, admin: false });
    const before = await pagesOf(b.id);
    await put(kobo, report(DOC, 0.9));
    expect(await pagesOf(b.id)).toEqual(before);

    const other = await linked(null, 'ravi');
    await put(other.kobo, report(DOC, 0.7));
    expect(await pagesOf(other.b.id)).toHaveLength(0);
    expect((await docRow(other.asha, DOC))!.percentage).toBe(0.7);
    expect(await (await as(other.asha, '/account')).text()).toContain('no page count');
  });

  it('stops recording once unlinked; the pages it recorded stay', async () => {
    const { asha, kobo, b, id } = await linked();
    await put(kobo, report(DOC, 0.2));
    await as(asha, `/account/koreader/documents/${id}/unlink`, { body: {} });
    await put(kobo, report(DOC, 0.6));
    expect((await pagesOf(b.id)).map((p) => p.page)).toEqual([60]);
  });

  it('links only to a book', async () => {
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    await put(kobo, report(DOC, 0.2));
    const record = await book(asha, { mediaType: 'vinyl', title: 'Blue' });
    const { id } = (await docRow(asha, DOC))!;
    expect((await as(asha, `/account/koreader/documents/${id}/link`, { body: { item: String(record.id) } })).headers.get('location')).toContain('koreader=gone');
    expect((await docRow(asha, DOC))!.itemId).toBeNull();
  });

  it('moves what a share page shows at once: the page cache is cleared as an in-app page clears it', async () => {
    const { kobo, b } = await linked();
    await updateSiteSettings(env.DB, { progressOnShares: true });
    const share = await createShare(env.DB, { token: newShareToken(), name: 'All', libraryId: b.libraryId });
    await put(kobo, report(DOC, 0.5));
    expect(await (await as(null, `/share/${share.token}/items/${b.id}`)).text()).toContain('p. 150'); // cached now
    await put(kobo, report(DOC, 0.6));
    expect(await (await as(null, `/share/${share.token}/items/${b.id}`)).text()).toContain('p. 180');
  });
});

describe('the account it belongs to', () => {
  it('takes its devices and reported books with it when the member is removed, and their id signs nothing in', async () => {
    const admin = await member('admin', 'admin');
    const asha = await member('asha');
    const kobo = await addDevice(asha);
    await put(kobo, report(DOC, 0.2));
    await deleteUser(env.DB, asha.id, admin.id);
    expect(await rows('SELECT id FROM kosync_devices')).toHaveLength(0);
    expect(await rows('SELECT id FROM kosync_documents')).toHaveLength(0);
    // a new member given the same id, and a device row as if it had survived: still bound to the old account's key
    const next = await createUser(env.DB, { username: 'newcomer', passwordHash: 'pbkdf2$1$x$y', role: 'member', mustChangePassword: false });
    expect(next.id).toBe(asha.id);
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(kobo.key)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT INTO kosync_devices (user_id, session_key, name, username, key_hash) VALUES (?1, ?2, ?3, ?4, ?5)').bind(next.id, asha.sessionKey, 'Kobo', kobo.username, sha).run();
    expect((await sync('GET', '/kosync/users/auth', { device: kobo })).status).toBe(401);
    expect((await put(kobo, report(DOC, 0.5))).status).toBe(401);
  });

  it('can’t add a device from a session with a temporary password', async () => {
    const user = await createUser(env.DB, { username: 'temp', passwordHash: 'pbkdf2$1$x$y', role: 'member', mustChangePassword: true });
    const token = await createSessionToken(env.SESSION_SECRET, user, Math.floor(Date.now() / 1000));
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(`${ORIGIN}/account/koreader`, { method: 'POST', headers: { cookie: `${SESSION_COOKIE}=${token}`, origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=Kobo' }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBeGreaterThanOrEqual(300);
    expect(await rows('SELECT id FROM kosync_devices')).toHaveLength(0);
    const page = await app.fetch(new Request(`${ORIGIN}/account`, { headers: { cookie: `${SESSION_COOKIE}=${token}` } }), env, createExecutionContext());
    expect(await page.text()).not.toContain('KOReader');
  });

  it('names a device as typed, cleaned and cut by characters; refuses an empty name; holds ten a member', async () => {
    const asha = await member('asha');
    const empty = await as(asha, '/account/koreader', { body: { name: ' ‮ ' } });
    expect(empty.status).toBe(422);
    expect(await empty.text()).toContain('role="alert"');
    await addDevice(asha, `Kobo‮${'📚'.repeat(50)}`);
    const [{ name }] = (await rows<{ name: string }>('SELECT name FROM kosync_devices')) as [{ name: string }];
    expect(name.startsWith('Kobo 📚')).toBe(true);
    expect([...name]).toHaveLength(40);
    for (let i = 1; i < 10; i++) await addDevice(asha, `Device ${i}`);
    const full = await as(asha, '/account/koreader', { body: { name: 'Eleventh' } });
    expect(full.status).toBe(422);
    expect(await rows('SELECT id FROM kosync_devices')).toHaveLength(10);
  });

  it('can’t revoke another member’s device', async () => {
    const asha = await member('asha');
    const ravi = await member('ravi', 'admin');
    const kobo = await addDevice(asha);
    const [{ id }] = (await rows<{ id: number }>('SELECT id FROM kosync_devices')) as [{ id: number }];
    await as(ravi, `/account/koreader/${id}/revoke`, { body: {} });
    expect((await sync('GET', '/kosync/users/auth', { device: kobo })).status).toBe(200);
  });
});
