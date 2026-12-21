// Reminders of due dates (ARCH.md §16 #130): which devices the hourly run wakes, when, and with what — an empty message,
// so that what is due is only ever read by the signed-in device itself.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLoan, createSession, deleteUser, savePushDevice } from '../src/db/queries';
import type { Bindings } from '../src/env';
import app from '../src/index';
import { b64url, createSessionToken, hashPassword, SESSION_COOKIE } from '../src/lib/auth';
import { pushEndpoint } from '../src/lib/push';
import { MAX_WAKES, sendReminders } from '../src/reminders';
import { book, member, rows, type Member } from './member-helpers';

const ORIGIN = 'https://books.example';
const FCM = 'https://fcm.googleapis.com/fcm/send/';
const DAY = '2026-12-22';
const at = (utc: string) => Date.parse(`${DAY}T${utc}:00Z`);

let bindings: Bindings;
let publicKey: CryptoKey;
let asha: Member;
let woken: Request[];
let answer: number;

beforeEach(async () => {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  publicKey = pair.publicKey;
  bindings = { ...env, PUSH_PRIVATE_KEY: JSON.stringify(await crypto.subtle.exportKey('jwk', pair.privateKey)) } as Bindings;
  asha = await member('asha');
  woken = [];
  answer = 201;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    woken.push(new Request(input, init));
    return new Response(null, { status: answer });
  });
});
afterEach(() => vi.unstubAllGlobals());

/** A session id as sign-in makes them, 22 characters, readable in a failure. */
const sidOf = (name: string) => name.padEnd(22, '_');

/** Signs `who` in on a device, and gives back its cookie. */
async function device(who: Member, sid: string, replaces?: string): Promise<string> {
  await createSession(env.DB, { id: who.id }, { sid: sidOf(sid), device: 'Test', replaces: replaces && sidOf(replaces) });
  const [account] = await rows<{ id: number; sessionKey: string; sessionGeneration: number }>(
    'SELECT id, session_key AS sessionKey, session_generation AS sessionGeneration FROM users WHERE id = ?1',
    who.id,
  );
  return `${SESSION_COOKIE}=${await createSessionToken(env.SESSION_SECRET!, account!, Math.floor(Date.now() / 1000), sidOf(sid))}`;
}
const remindOn = async (who: Member, sid: string, zone = 'UTC') => {
  const cookie = await device(who, sid);
  await savePushDevice(env.DB, { endpoint: FCM + sid, userId: who.id, sessionId: sidOf(sid), zone, origin: ORIGIN });
  return cookie;
};
async function lend(title: string, dueOn: string | null, borrower = 'Ravi') {
  return createLoan(env.DB, { itemId: (await book(asha, { title })).id, borrower, dueOn });
}
async function request(path: string, cookie: string, body?: Record<string, string>, b: Bindings = bindings) {
  const ctx = createExecutionContext();
  const res = await app.fetch(
    new Request(ORIGIN + path, { method: body ? 'POST' : 'GET', headers: { cookie, origin: ORIGIN }, body: body && new URLSearchParams(body), redirect: 'manual' }),
    b,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}
const sentTo = () => woken.map((r) => r.url.replace(FCM, '')).sort();

describe('the hourly run', () => {
  it('wakes a device once a day, in its own morning, when something is due', async () => {
    await lend('Dune', DAY);
    await remindOn(asha, 'chennai', 'Asia/Kolkata');
    await remindOn(asha, 'utc');
    await sendReminders(bindings, at('03:00')); // 08:30 in Chennai
    expect(sentTo()).toEqual([]);
    await sendReminders(bindings, at('04:00')); // 09:30
    expect(sentTo()).toEqual(['chennai']);
    await sendReminders(bindings, at('05:00'));
    await sendReminders(bindings, at('09:00'));
    await sendReminders(bindings, at('10:00'));
    expect(sentTo()).toEqual(['chennai', 'utc']);
  });

  it('sends an empty message, signed for that push service with this instance’s key', async () => {
    await lend('Dune', DAY, 'Someone Private');
    await remindOn(asha, 'one');
    await sendReminders(bindings, at('09:00'));
    const [push] = woken;
    expect(await push!.text()).toBe('');
    expect(JSON.stringify([...push!.headers]) + push!.url).not.toMatch(/Dune|Private/);
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(push!.headers.get('authorization')!)!;
    const [head, claims, signature] = token!.split('.');
    expect(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, b64url.decode(signature!), new TextEncoder().encode(`${head}.${claims}`))).toBe(true);
    expect(JSON.parse(new TextDecoder().decode(b64url.decode(claims!)))).toEqual({ aud: 'https://fcm.googleapis.com', exp: at('21:00') / 1000, sub: ORIGIN });
    expect(b64url.decode(k!)).toEqual(new Uint8Array((await crypto.subtle.exportKey('raw', publicKey)) as ArrayBuffer));
  });

  it('reminds two days before, on the day, the day after, then weekly, and never of what is back or has no date', async () => {
    const days: Record<string, boolean> = {
      '2026-12-25': false, '2026-12-24': true, '2026-12-23': false, '2026-12-22': true, '2026-12-21': true,
      '2026-12-20': false, '2026-12-15': true, '2026-12-14': false, '2026-12-08': true,
    };
    for (const [dueOn, expected] of Object.entries(days)) {
      await env.DB.batch([env.DB.prepare('DELETE FROM loans'), env.DB.prepare('DELETE FROM push_devices')]);
      await lend('Dune', dueOn);
      await remindOn(asha, `d-${dueOn}`);
      woken = [];
      await sendReminders(bindings, at('09:00'));
      expect(woken.length === 1, dueOn).toBe(expected);
    }
    await env.DB.prepare('DELETE FROM loans').run();
    await lend('No date', null);
    await lend('Back', DAY);
    await env.DB.prepare("UPDATE loans SET returned_on = '2026-12-20' WHERE due_on IS NOT NULL").run();
    await remindOn(asha, 'quiet');
    woken = [];
    await sendReminders(bindings, at('09:00'));
    expect(woken).toEqual([]);
  });

  it('tries again next hour after a failure, not at night, and forgets a device whose browser dropped it', async () => {
    await lend('Dune', DAY);
    await remindOn(asha, 'one');
    answer = 500;
    await sendReminders(bindings, at('18:00'));
    await sendReminders(bindings, at('19:00'));
    await sendReminders(bindings, at('20:00'));
    expect(woken).toHaveLength(2);
    answer = 410;
    await sendReminders(bindings, at('12:00'));
    expect(await rows('SELECT * FROM push_devices')).toEqual([]);
  });

  it('never wakes a device that is signed out, timed out or behind a password change elsewhere', async () => {
    await lend('Dune', DAY);
    for (const sid of ['out', 'old', 'gen', 'live']) await remindOn(asha, sid);
    await env.DB.batch([
      env.DB.prepare("DELETE FROM sessions WHERE id = 'out___________________'"),
      env.DB.prepare("UPDATE sessions SET last_seen_at = datetime('now', '-31 days') WHERE id = 'old___________________'"),
      env.DB.prepare("UPDATE sessions SET generation = generation - 1 WHERE id = 'gen___________________'"),
    ]);
    await sendReminders(bindings, at('09:00'));
    expect(sentTo()).toEqual(['live']);
    expect(await rows('SELECT session_id AS s FROM push_devices')).toEqual([{ s: sidOf('live') }]);
  });

  it('stays inside the free plan with many devices, and reaches the rest an hour later', async () => {
    await lend('Dune', DAY);
    for (const who of [asha, await member('b'), await member('c')]) for (let i = 0; i < 18; i++) await remindOn(who, `${who.name}${i}`);
    await sendReminders(bindings, at('09:00'));
    expect(woken).toHaveLength(MAX_WAKES);
    await sendReminders(bindings, at('10:00'));
    expect(new Set(sentTo()).size).toBe(54);
    expect(woken).toHaveLength(54);
  });

  it('does nothing without a key, with a bad one, or on a restored copy', async () => {
    await lend('Dune', DAY);
    await remindOn(asha, 'one');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await sendReminders({ ...bindings, PUSH_PRIVATE_KEY: undefined }, at('09:00'));
    await sendReminders({ ...bindings, PUSH_PRIVATE_KEY: '{"kty":"no"}' }, at('09:00'));
    await sendReminders({ ...bindings, FEDERATION_OFFLINE: '1' }, at('09:00'));
    expect(woken).toEqual([]);
  });
});

describe('whose device it is', () => {
  it('follows a member through a new password on that device, and never to the next person signing in there', async () => {
    await remindOn(asha, 'one');
    await remindOn(asha, 'other');
    const held = `${SESSION_COOKIE}=${await createSessionToken(env.SESSION_SECRET!, { id: asha.id, sessionKey: asha.sessionKey }, Math.floor(Date.now() / 1000), sidOf('one'))}`;
    const res = await request('/account/sign-out-others', held, {});
    const now = /nalanda_session=[^;]+/.exec(res.headers.getSetCookie().join())![0];
    await lend('Dune', DAY);
    await sendReminders(bindings, at('09:00'));
    expect(sentTo()).toEqual(['one']); // the same browser, under its new session; the other device is out
    const ravi = await member('ravi');
    await env.DB.prepare('UPDATE users SET password_hash = ?1 WHERE id = ?2').bind(await hashPassword('right horse'), ravi.id).run();
    expect((await request('/auth/login', now, { username: 'ravi', password: 'right horse' })).headers.get('location')).toBe('/');
    await env.DB.prepare('UPDATE push_devices SET checked_on = NULL').run();
    await sendReminders(bindings, at('10:00'));
    expect(woken).toHaveLength(1);
    expect(await rows('SELECT * FROM push_devices')).toEqual([]);
  });

  it('goes with the account', async () => {
    await remindOn(asha, 'one');
    await deleteUser(env.DB, asha.id);
    expect(await rows('SELECT * FROM push_devices')).toEqual([]);
  });
});

describe('Account', () => {
  it('turns reminders on for this device, sends one, and turns them off', async () => {
    const cookie = `${await device(asha, 'one')}; tz=Asia/Kolkata`;
    expect(await (await request('/account', cookie)).text()).toContain('data-reminders="');
    expect((await request('/account/reminders', cookie, { endpoint: `${FCM}abc` })).headers.get('location')).toBe('/account?reminders=on#reminders');
    expect(await rows('SELECT endpoint, session_id AS s, zone, origin FROM push_devices')).toEqual([{ endpoint: `${FCM}abc`, s: sidOf('one'), zone: 'Asia/Kolkata', origin: ORIGIN }]);
    const html = await (await request('/account', cookie)).text();
    expect(html).toContain('/account/reminders/off');
    expect(html).not.toContain(`${FCM}abc`);
    expect((await request('/account/reminders/test', cookie, {})).headers.get('location')).toBe('/account?reminders=sent#reminders');
    expect(woken).toHaveLength(1);
    await request('/account/reminders/off', cookie, {});
    expect(await rows('SELECT * FROM push_devices')).toEqual([]);
  });

  it('takes nothing without the instance’s key, and tells an admin alone how to add one', async () => {
    const cookie = await device(asha, 'one');
    const off = { ...bindings, PUSH_PRIVATE_KEY: undefined };
    const page = async (role: string, from: Bindings = off) => {
      await env.DB.prepare('UPDATE users SET role = ?1 WHERE id = ?2').bind(role, asha.id).run();
      return (await request('/account', cookie, undefined, from)).text();
    };
    expect(await page('member')).not.toContain('id="reminders"');
    expect(await page('member', bindings)).toContain('data-reminders=');
    const admin = await page('admin');
    expect(admin).toContain('runbooks/deploy.md#reminders');
    expect(admin).not.toContain('data-reminders=');
    expect(await page('admin', bindings)).not.toContain('runbooks/deploy.md#reminders');
    expect((await request('/account/reminders', cookie, { endpoint: `${FCM}abc` }, off)).status).toBe(404);
  });

  it('sends only to the browsers’ own push services', async () => {
    for (const good of [`${FCM}x`, 'https://updates.push.services.mozilla.com/wpush/v2/x', 'https://web.push.apple.com/x', 'https://wns2-par02p.notify.windows.com/w/?token=x']) {
      expect(pushEndpoint(good), good).toBe(good);
    }
    for (const bad of ['http://fcm.googleapis.com/x', 'https://fcm.googleapis.com.evil.example/x', 'https://evilpush.apple.com/x', 'https://fcm.googleapis.com:8443/x', 'https://a@fcm.googleapis.com/x', 'https://127.0.0.1/x', 'nope', '', null, `${FCM}${'x'.repeat(1_000)}`]) {
      expect(pushEndpoint(bad), String(bad)).toBeNull();
    }
    const cookie = await device(asha, 'one');
    expect((await request('/account/reminders', cookie, { endpoint: 'https://evil.example/x' })).headers.get('location')).toBe('/account?reminders=refused#reminders');
    expect(await rows('SELECT * FROM push_devices')).toEqual([]);
  });
});

describe('what a woken device is told', () => {
  const today = () => new Date().toISOString().slice(0, 10);
  const due = async (cookie: string) => (await request('/reminders/due', cookie)).json() as Promise<{ title: string; body: string; url: string }>;

  it('is what is due now, in the member’s language, from both sides', async () => {
    const cookie = await device(asha, 'one');
    expect(await due(cookie)).toEqual({ title: 'Nothing to remind you of today', body: '', url: '/loans' });
    await env.DB.prepare('INSERT INTO borrows (item_id, lender, borrowed_on, due_on) VALUES (?1, ?2, ?3, ?3)').bind((await book(asha, { title: 'Emma', copies: 0 })).id, 'Library', today()).run();
    expect(await due(cookie)).toEqual({ title: '1 item due back', body: `Emma: borrowed from Library, due ${today()}`, url: '/borrowed' });
    for (let i = 0; i < 5; i++) await lend(`Loan ${i}`, today());
    const all = await due(cookie);
    expect(all.title).toBe('6 items due back');
    expect(all.body.split('\n')).toHaveLength(5);
    expect(all.body).toContain('and 2 more');
    await env.DB.prepare("UPDATE users SET locale = 'ta' WHERE id = ?1").bind(asha.id).run();
    expect((await due(cookie)).title).toBe('6 பொருட்கள் திரும்ப வேண்டும்');
  });

  it('is nothing at all once signed out', async () => {
    expect((await request('/reminders/due', '')).status).toBe(302);
  });
});

describe('a database without the reminders table — an older backup, or a migration that failed', () => {
  it('still signs people in, on a browser that was signed in before', async () => {
    await device(asha, 'one');
    await env.DB.prepare('DROP TABLE push_devices').run();
    const held = await device(asha, 'two');
    const passwordHash = await hashPassword('right horse');
    await env.DB.prepare('UPDATE users SET password_hash = ?1 WHERE id = ?2').bind(passwordHash, asha.id).run();
    const res = await request('/auth/login', held, { username: 'asha', password: 'right horse' });
    expect(res.headers.get('location')).toBe('/');
    expect(await rows("SELECT id FROM sessions WHERE id LIKE 'two%'")).toEqual([]);
  });
});
