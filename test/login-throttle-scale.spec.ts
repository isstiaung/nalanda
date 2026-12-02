// The login throttle against someone with addresses to spare (ARCH.md §16 #121). Three things hold: every statement
// on `login_attempts` reads a range of its index, never the table, so a check costs the same few rows however large
// the table is; an IPv6 address counts by its /64, so one home line is one key; and the instance as a whole takes
// thirty failures a window, whatever addresses and names they came from — the 31st is 429 before any password is
// hashed. Sessions already signed in, a right recovery code and a reset link are not held by that ceiling.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createUser, LOGIN_ATTEMPT_CEILING, LOGIN_ATTEMPT_LIMIT, LOGIN_THROTTLE_SQL, recordLoginAttempt } from '../src/db/queries';
import app from '../src/index';
import { hashPassword, SESSION_COOKIE } from '../src/lib/auth';
import { addressKey } from '../src/lib/client-address';
import { as, member, rows } from './member-helpers';
import * as resetLink from '../scripts/reset-link.mjs';

const ORIGIN = 'http://nalanda.test';
const TOO_MANY = 'Too many attempts';
const WRONG = 'Wrong username or password.';

/** A POST as Cloudflare would hand it over from `ip`; no `ip` at all is `wrangler dev`. */
async function post(path: string, form: Record<string, string>, ip?: string, cookie?: string) {
  const headers: Record<string, string> = { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' };
  if (ip !== undefined) headers['cf-connecting-ip'] = ip;
  if (cookie) headers.cookie = cookie;
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`${ORIGIN}${path}`, { method: 'POST', headers, body: new URLSearchParams(form).toString(), redirect: 'manual' }), env, ctx);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, text, location: res.headers.get('location'), setCookie: res.headers.get('set-cookie') ?? '' };
}

const login = (username: string, password: string, ip?: string) => post('/auth/login', { username, password }, ip);
const attempts = () => rows<{ ip: string; username: string }>('SELECT ip, username FROM login_attempts ORDER BY rowid');
const user = async (username: string, role: 'admin' | 'member' = 'admin') =>
  createUser(env.DB, { username, passwordHash: await hashPassword('correct horse'), role, mustChangePassword: false });

/** The ceiling spent as an attacker spends it: a new address and a made-up name each time. */
async function spendCeiling() {
  for (let i = 0; i < LOGIN_ATTEMPT_CEILING; i++) {
    const res = await login(`made-up-${i}`, 'guess', `198.51.100.${i}`);
    expect(res.status, `attempt ${i}`).toBe(200);
  }
}

describe('addressKey()', () => {
  it('leaves an IPv4 address as it is, and no header as "local"', () => {
    expect(addressKey('203.0.113.9')).toBe('203.0.113.9');
    expect(addressKey(' 203.0.113.9 ')).toBe('203.0.113.9');
    expect(addressKey('0.0.0.0')).toBe('0.0.0.0');
    expect(addressKey('255.255.255.255')).toBe('255.255.255.255');
    expect(addressKey(undefined)).toBe('local');
    expect(addressKey(null)).toBe('local');
  });

  it('keys an IPv6 address by its /64, however it is written', () => {
    const key = '2001:db8:12:3400::/64';
    for (const a of [
      '2001:db8:12:3400::1',
      '2001:db8:12:3400:ffff:ffff:ffff:ffff',
      '2001:0DB8:0012:3400:0000:0000:0000:0001',
      '2001:db8:12:3400:1::',
      '[2001:db8:12:3400::1]',
      '2001:db8:12:3400::1%eth0',
      '2001:db8:12:3400::203.0.113.9',
    ]) {
      expect(addressKey(a), a).toBe(key);
    }
    expect(addressKey('2001:db8:12:3401::1')).toBe('2001:db8:12:3401::/64'); // the next /64 is someone else
    expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(addressKey('::1')).toBe('0:0:0:0::/64');
    expect(addressKey('::')).toBe('0:0:0:0::/64');
    expect(addressKey('fe80::1%en0')).toBe('fe80:0:0:0::/64');
  });

  it('reads an IPv4-mapped IPv6 address as the IPv4 address it is', () => {
    expect(addressKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(addressKey('::FFFF:cb00:7109')).toBe('203.0.113.9');
    expect(addressKey('0:0:0:0:0:ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(addressKey('[::ffff:203.0.113.9]')).toBe('203.0.113.9');
  });

  it('gives everything that is no address one key, so making headers up makes no new counters', () => {
    for (const bad of [
      '',
      ' ',
      'attacker-1',
      '203.0.113',
      '203.0.113.256',
      '203.0.113.9.1',
      '1234',
      ':',
      ':::',
      '1::2::3',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7:8:9',
      '1:2:3:4:5:6:7::8',
      '12345::1',
      'g::1',
      '::1.2.3',
      '1.2.3.4::1',
      '2001:db8::1, 203.0.113.9',
      `2001:db8::${'1'.repeat(60)}`,
      "'; DROP TABLE login_attempts; --",
      '%eth0',
      '[]',
    ]) {
      expect(addressKey(bad), JSON.stringify(bad)).toBe('invalid');
    }
  });
});

describe('an IPv6 address counts by its /64', () => {
  it('ten wrong guesses from one /64 — a new address and a new name each time — and the eleventh is refused', async () => {
    await user('asha');
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) {
      const res = await login(`made-up-${i}`, 'guess', `2001:db8:12:3400:${(i + 1).toString(16)}::${i + 1}`);
      expect(res.status, `guess ${i}`).toBe(200);
      expect(res.text).toContain(WRONG);
    }
    expect(new Set((await attempts()).map((a) => a.ip))).toEqual(new Set(['2001:db8:12:3400::/64']));
    const eleventh = await login('made-up-x', 'guess', '2001:db8:12:3400:abcd::99');
    expect(eleventh.status).toBe(429);
    expect(eleventh.text).toContain(TOO_MANY);
    // the right password from that line too; the next /64 along is another household, and signs in
    expect((await login('asha', 'correct horse', '2001:db8:12:3400::7')).status).toBe(429);
    expect((await login('asha', 'correct horse', '2001:db8:12:3401::7')).status).toBe(302);
  });

  it('for the counters that go by address alone: a code typed, a scan asked for, setup’s secret', async () => {
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) {
      expect((await post('/setup', { username: 'admin', password: 'first-password', confirm: 'first-password', secret: `wrong-${i}` }, `2001:db8:aa:1::${i + 1}`)).status).toBe(200);
    }
    expect((await post('/setup', { username: 'admin', password: 'first-password', confirm: 'first-password', secret: env.SESSION_SECRET }, '2001:db8:aa:1:9::9')).status).toBe(429);
    expect(new Set((await attempts()).map((a) => a.ip))).toEqual(new Set(['#setup:2001:db8:aa:1::/64']));
    await env.DB.prepare('DELETE FROM login_attempts').run();

    await user('asha');
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) {
      expect((await post('/pair', { code: 'ABCD-EFGH' }, `2001:db8:aa:2::${i + 1}`)).status, `code ${i}`).toBe(200);
      expect((await post('/pair/scan', {}, `2001:db8:aa:3::${i + 1}`)).status, `scan ${i}`).toBe(200);
    }
    expect((await post('/pair', { code: 'ABCD-EFGH' }, '2001:db8:aa:2:1:1:1:1')).status).toBe(429);
    expect((await post('/pair/scan', {}, '2001:db8:aa:3:1:1:1:1')).status).toBe(429);
    expect(new Set((await attempts()).map((a) => a.ip))).toEqual(new Set(['#code:2001:db8:aa:2::/64', '#scan:2001:db8:aa:3::/64']));
    // each counter is still its own: the same line's password tries are untouched
    expect((await login('asha', 'correct horse', '2001:db8:aa:2::1')).status).toBe(302);
  });
});

describe('an IPv4 address counts as it did', () => {
  it('by the whole address: a neighbour is another key, and the row holds the address itself', async () => {
    await user('asha');
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) await login(`made-up-${i}`, 'guess', '203.0.113.7');
    expect(new Set((await attempts()).map((a) => a.ip))).toEqual(new Set(['203.0.113.7']));
    expect((await login('asha', 'correct horse', '203.0.113.7')).status).toBe(429);
    expect((await login('asha', 'correct horse', '203.0.113.8')).status).toBe(302);
  });

  it('and the same address written as IPv4-mapped IPv6 is the same key', async () => {
    await user('asha');
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) await login(`made-up-${i}`, 'guess', i % 2 ? '203.0.113.7' : '::ffff:203.0.113.7');
    expect((await login('asha', 'correct horse', '::ffff:cb00:7107')).status).toBe(429);
  });

  it('no header at all is "local", as under wrangler dev; a header that is no address is one key for all of them', async () => {
    await user('asha');
    await login('asha', 'wrong');
    await login('asha', 'wrong', 'made-up-1');
    await login('asha', 'wrong', 'made-up-2');
    expect((await attempts()).map((a) => a.ip)).toEqual(['local', 'invalid', 'invalid']);
  });
});

describe('what a check reads', () => {
  it('no statement on login_attempts scans it: each is a search of the index, or of the row by its id', async () => {
    const binds: Record<keyof typeof LOGIN_THROTTLE_SQL, unknown[]> = {
      record: ['203.0.113.9', 'asha', 10, '-10 minutes', 1, 30, 0, null],
      prune: [],
      forget: [1],
      takeBack: [1, 'sid'],
    };
    for (const [name, sql] of Object.entries(LOGIN_THROTTLE_SQL) as [keyof typeof LOGIN_THROTTLE_SQL, string][]) {
      const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds[name]).all<{ detail: string }>()).results.map((r) => r.detail);
      const onTable = plan.filter((d) => /\b(login_attempts|users|recovery_codes|sessions)\b|\b[ur]\b/.test(d));
      expect(onTable.length, `${name}: ${plan.join(' | ')}`).toBeGreaterThan(0);
      for (const detail of onTable) expect(detail, `${name}: ${plan.join(' | ')}`).toMatch(/^SEARCH /);
      // and the search of login_attempts is by a key — the index's range or the rowid — never a walk of a whole index
      for (const detail of plan.filter((d) => d.includes('login_attempts'))) {
        expect(detail, name).toMatch(/USING ((COVERING )?INDEX idx_login_attempts_at \(attempted_at[<>]\?\)|INTEGER PRIMARY KEY \(rowid=\?\))/);
      }
    }
  });

  it('stays flat as the table grows: 120 logins from 120 addresses, then 1,200, cost what the first did', async () => {
    // the app's own function, with the rows each statement of its batch read
    const read: number[][] = [];
    const counted = {
      prepare: (sql: string) => env.DB.prepare(sql),
      batch: async (statements: D1PreparedStatement[]) => {
        const results = await env.DB.batch(statements);
        read.push(results.map((r) => r.meta.rows_read));
        return results;
      },
    } as unknown as D1Database;
    const check = async (n: number) => {
      read.length = 0;
      expect(await recordLoginAttempt(counted, `192.0.2.${n % 250}`, `probe-${n}`)).not.toBeNull();
      await env.DB.prepare(`DELETE FROM login_attempts WHERE username = ?1`).bind(`probe-${n}`).run();
      return { record: read[0]![0]!, prune: read[0]![1]! };
    };
    // what the review measured: rows an attacker left, each from its own address under its own name, still inside the
    // hour they live — here just past the window, as they are once the ceiling has refused the rest
    const leave = async (from: number, to: number) => {
      const values = Array.from({ length: to - from }, (_, i) => `('10.${Math.floor((from + i) / 250)}.${(from + i) % 250}.1', 'made-up-${from + i}', datetime('now', '-${11 + ((from + i) % 45)} minutes'))`);
      for (let i = 0; i < values.length; i += 100) await env.DB.prepare(`INSERT INTO login_attempts (ip, username, attempted_at) VALUES ${values.slice(i, i + 100).join(',')}`).run();
    };
    const empty = await check(0);
    await leave(0, 120);
    const at120 = await check(1);
    await leave(120, 1200);
    expect((await rows<{ n: number }>('SELECT count(*) AS n FROM login_attempts'))[0]!.n).toBe(1200);
    const at1200 = await check(2);
    expect(at120).toEqual(empty);
    expect(at1200).toEqual(empty);
    expect(empty.record).toBeLessThanOrEqual(5); // measured: 3, and 1 for the prune — before the index, 242 and 121 at 120 rows

    // the most a check can read is the window's rows, and the ceiling is what bounds those
    await env.DB.prepare(`UPDATE login_attempts SET attempted_at = datetime('now', '-1 minutes') WHERE rowid IN (SELECT rowid FROM login_attempts LIMIT ?1)`).bind(LOGIN_ATTEMPT_CEILING).run();
    read.length = 0;
    expect(await recordLoginAttempt(counted, '192.0.2.251', 'probe-full')).toBeNull();
    expect(read[0]![0]!).toBeLessThanOrEqual(LOGIN_ATTEMPT_CEILING + 5);
    expect(read[0]![0]!).toBeGreaterThanOrEqual(LOGIN_ATTEMPT_CEILING);
    expect(read[0]![1]!).toBeLessThanOrEqual(1);
  });

  it('and the prune reads only what it deletes', async () => {
    await env.DB.prepare(`INSERT INTO login_attempts (ip, username, attempted_at) VALUES ('203.0.113.1', 'old-1', datetime('now', '-61 minutes')), ('203.0.113.2', 'old-2', datetime('now', '-2 hours')), ('203.0.113.3', 'kept', datetime('now', '-59 minutes'))`).run();
    await login('someone', 'guess', '203.0.113.4');
    expect((await attempts()).map((a) => a.username)).toEqual(['kept', 'someone']);
  });
});

describe('the ceiling across every address and name', () => {
  it('takes thirty failures a window and refuses the next with 429, before any password is looked at — the right one included', async () => {
    await user('asha');
    await spendCeiling();
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING);
    const next = await login('made-up-next', 'guess', '192.0.2.77');
    expect(next.status).toBe(429);
    expect(next.text).toContain(TOO_MANY);
    expect(next.text).not.toContain('aria-invalid');
    // nobody's own ten is near: this is the ceiling alone, and it holds the right password out too
    const asha = await login('asha', 'correct horse', '192.0.2.78');
    expect(asha.status).toBe(429);
    expect(asha.setCookie).not.toContain(SESSION_COOKIE);
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING); // a refused attempt writes nothing: the table has stopped growing
    // and so do the other ways in that count there: a code typed, a scan asked for
    expect((await post('/pair', { code: 'ABCD-EFGH' }, '192.0.2.79')).status).toBe(429);
    expect((await post('/pair/scan', {}, '192.0.2.80')).status).toBe(429);
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING);
    // the window passes, and login is as it was
    await env.DB.prepare("UPDATE login_attempts SET attempted_at = datetime('now', '-11 minutes')").run();
    expect((await login('asha', 'correct horse', '192.0.2.78')).status).toBe(302);
  });

  it('stops a burst in parallel, each from its own address under its own name, at thirty', async () => {
    const burst = await Promise.all(Array.from({ length: 70 }, (_, i) => login(`made-up-${i}`, 'guess', `2001:db8:${i.toString(16)}:1::1`)));
    expect(burst.filter((r) => r.status === 200 && r.text.includes(WRONG))).toHaveLength(LOGIN_ATTEMPT_CEILING);
    expect(burst.filter((r) => r.status === 429 && r.text.includes(TOO_MANY))).toHaveLength(70 - LOGIN_ATTEMPT_CEILING);
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING);
  });

  it('a login that succeeds leaves nothing towards it', async () => {
    await user('asha');
    for (let i = 0; i < LOGIN_ATTEMPT_CEILING + 5; i++) expect((await login('asha', 'correct horse', `198.51.100.${i}`)).status).toBe(302);
    expect(await attempts()).toEqual([]);
  });

  it('shuts nobody already signed in out: their pages, and their own password under Account', async () => {
    const ravi = await member('ravi');
    await env.DB.prepare('UPDATE users SET password_hash = ?1 WHERE id = ?2').bind(await hashPassword('correct horse'), ravi.id).run();
    await spendCeiling();
    expect((await as(ravi, '/')).status).toBe(200);
    expect((await as(ravi, '/account')).status).toBe(200);
    // the current password is still checked — and still counted, by this account and this address, to their ten
    const wrong = await as(ravi, '/account/password', { body: { current: 'not it', next: 'new password 1', confirm: 'new password 1' }, ip: '203.0.113.9' });
    expect(wrong.status).toBe(200);
    expect(await wrong.text()).toContain('Current password is wrong.');
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING + 1);
    for (let i = 1; i < LOGIN_ATTEMPT_LIMIT; i++) await as(ravi, '/account/password', { body: { current: `guess-${i}`, next: 'new password 1', confirm: 'new password 1' }, ip: '203.0.113.9' });
    expect((await as(ravi, '/account/password', { body: { current: 'correct horse', next: 'new password 1', confirm: 'new password 1' }, ip: '203.0.113.9' })).status).toBe(429);
    await env.DB.prepare(`DELETE FROM login_attempts WHERE username = 'ravi'`).run();
    const changed = await as(ravi, '/account/password', { body: { current: 'correct horse', next: 'new password 1', confirm: 'new password 1' }, ip: '203.0.113.9' });
    expect(changed.status).toBe(302);
    expect(changed.headers.get('location')).toBe('/account?ok=1');
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING);
  });

  it('lets an admin’s recovery code through when it is right — and answers a wrong one as it answers everyone', async () => {
    const setup = await post('/setup', { secret: env.SESSION_SECRET, username: 'admin', password: 'first-password', confirm: 'first-password' }, '203.0.113.9');
    const code = /class="recovery-digits mono">([A-Z2-9-]{24})</.exec(setup.text)![1]!;
    await spendCeiling();
    const recover = (form: Record<string, string>, ip: string) => post('/recover', { username: 'admin', password: 'second-password', confirm: 'second-password', ...form }, ip);
    // a wrong code, for the admin or for nobody: 429, the same page — nothing about which names exist
    const wrongCode = await recover({ code: 'ABCD-EFGH-JKMN-PQRS-TUVW' }, '192.0.2.1');
    const wrongName = await recover({ username: 'nobody', code }, '192.0.2.2');
    expect(wrongCode.status).toBe(429);
    expect(wrongName.status).toBe(429);
    expect(wrongCode.text).toContain(TOO_MANY);
    expect(wrongName.text.replaceAll('value="nobody"', 'value="admin"')).toBe(wrongCode.text);
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING);
    // the right one signs the admin in with a new password, and leaves no row
    const right = await recover({ code }, '192.0.2.3');
    expect(right.status).toBe(200);
    expect(right.setCookie).toContain(SESSION_COOKIE);
    expect(right.text).toMatch(/class="recovery-digits mono">[A-Z2-9-]{24}</);
    expect(await attempts()).toHaveLength(LOGIN_ATTEMPT_CEILING);
    // login itself is still shut, for the new password as for any
    expect((await login('admin', 'second-password', '192.0.2.3')).status).toBe(429);
  });

  it('a right recovery code is still held by its own address’s ten and its account’s', async () => {
    const setup = await post('/setup', { secret: env.SESSION_SECRET, username: 'admin', password: 'first-password', confirm: 'first-password' }, '203.0.113.9');
    const code = /class="recovery-digits mono">([A-Z2-9-]{24})</.exec(setup.text)![1]!;
    for (let i = 0; i < LOGIN_ATTEMPT_LIMIT; i++) await login('admin', `guess-${i}`, `198.51.100.${i}`);
    const res = await post('/recover', { username: 'admin', password: 'second-password', confirm: 'second-password', code }, '192.0.2.3');
    expect(res.status).toBe(429);
  });

  it('and npm run reset-admin’s link works through it', async () => {
    await post('/setup', { secret: env.SESSION_SECRET, username: 'admin', password: 'first-password', confirm: 'first-password' }, '203.0.113.9');
    await spendCeiling();
    const account = (await env.DB.prepare(resetLink.accountSql('admin')).first()) as { id: number; sessionKey: string };
    const secret = resetLink.newLinkSecret();
    const tokenHash = await resetLink.sha256Hex(secret);
    for (const sql of resetLink.resetLinkStatements({ id: account.id, sessionKey: account.sessionKey, newSessionKey: null, tokenHash })) await env.DB.prepare(sql).run();
    const used = await post(`/join/${secret}`, { password: 'second-password', confirm: 'second-password' }, '192.0.2.9');
    expect(used.setCookie).toContain(SESSION_COOKIE);
    const cookie = new RegExp(`${SESSION_COOKIE}=[^;]+`).exec(used.setCookie)![0];
    expect((await as({ id: account.id, name: 'admin', cookie, admin: true, sessionKey: account.sessionKey }, '/account')).status).toBe(200);
  });
});

describe('a database the index migration has not reached', () => {
  it('still signs people in: the statements name no index, so they scan instead of failing', async () => {
    await env.DB.prepare('DROP INDEX idx_login_attempts_at').run();
    await createUser(env.DB, { username: 'asha', passwordHash: await hashPassword('correct horse battery'), role: 'admin', mustChangePassword: false });
    const wrong = await post('/auth/login', { username: 'asha', password: 'nope' }, '192.0.2.9');
    expect([wrong.status, wrong.text.includes(WRONG)]).toEqual([200, true]);
    const right = await post('/auth/login', { username: 'asha', password: 'correct horse battery' }, '192.0.2.9');
    expect(right.status).toBe(302);
    expect(right.setCookie).toContain(SESSION_COOKIE);
  });
});
