// Passkeys (ARCH.md §16 #131), against an authenticator made of WebCrypto: what signs in, and everything that must not.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { createUser, deleteUser, MAX_PASSKEYS, signOutOtherDevices, usePasskey } from '../src/db/queries';
import app from '../src/index';
import { b64url, createSessionToken, hashPassword, SESSION_COOKIE } from '../src/lib/auth';
import { CHALLENGE_COOKIE, newChallenge, rawSignature, readChallenge } from '../src/lib/webauthn';
import { rows } from './member-helpers';

const ORIGIN = 'https://books.example';
const enc = new TextEncoder();
const text = (v: ArrayBuffer | Uint8Array) => b64url.encode(v);
const concat = (...parts: Uint8Array[]) => new Uint8Array(parts.flatMap((p) => [...p]));

type Person = { id: number; cookie: string };
async function person(username: string): Promise<Person> {
  const user = await createUser(env.DB, { username, passwordHash: await hashPassword('right horse'), role: 'member', mustChangePassword: false });
  return { id: user.id, cookie: `${SESSION_COOKIE}=${await createSessionToken(env.SESSION_SECRET!, user, Math.floor(Date.now() / 1000))}` };
}

async function post(path: string, body: Record<string, string>, cookie = '', origin = ORIGIN) {
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(origin + path, { method: 'POST', headers: { cookie, origin }, body: new URLSearchParams(body), redirect: 'manual' }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const cookieOf = (res: Response, name: string) => new RegExp(`(${name}=[^;]+)`).exec(res.headers.getSetCookie().join('\n'))?.[1] ?? '';

/** DER, as authenticators sign: two integers, a zero in front of one whose top bit is set. */
function der(raw: Uint8Array): Uint8Array {
  const int = (v: Uint8Array) => {
    let i = 0;
    while (i < 31 && v[i] === 0) i++;
    const body = v[i]! & 0x80 ? concat(new Uint8Array([0]), v.subarray(i)) : v.subarray(i);
    return concat(new Uint8Array([2, body.length]), body);
  };
  const both = concat(int(raw.subarray(0, 32)), int(raw.subarray(32)));
  return concat(new Uint8Array([0x30, both.length]), both);
}

type Lie = { origin?: string; rp?: string; flags?: number; type?: string; challenge?: string; crossOrigin?: boolean };

async function authenticator(algorithm: '-7' | '-257' = '-7') {
  const params =
    algorithm === '-7'
      ? { name: 'ECDSA', namedCurve: 'P-256' }
      : { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' };
  const pair = (await crypto.subtle.generateKey(params, true, ['sign', 'verify'])) as CryptoKeyPair;
  const id = crypto.getRandomValues(new Uint8Array(32));
  const spki = text((await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer);
  const client = (type: string, challenge: string, lie: Lie) =>
    enc.encode(JSON.stringify({ type: lie.type ?? type, challenge: lie.challenge ?? challenge, origin: lie.origin ?? ORIGIN, crossOrigin: lie.crossOrigin ?? false }));
  const head = async (flags: number, lie: Lie) =>
    concat(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(lie.rp ?? 'books.example'))), new Uint8Array([lie.flags ?? flags, 0, 0, 0, 0]));
  return {
    id: text(id),
    async create(challenge: string, lie: Lie = {}) {
      const data = concat(await head(0x45, lie), new Uint8Array(16), new Uint8Array([0, 32]), id, new Uint8Array([0xa0]));
      return { id: text(id), client: text(client('webauthn.create', challenge, lie)), authenticator: text(data), publicKey: spki, algorithm };
    },
    async get(challenge: string, lie: Lie = {}) {
      const said = client('webauthn.get', challenge, lie);
      const data = await head(0x05, lie);
      const over = concat(data, new Uint8Array(await crypto.subtle.digest('SHA-256', said)));
      const signature = new Uint8Array(await crypto.subtle.sign(algorithm === '-7' ? { name: 'ECDSA', hash: 'SHA-256' } : 'RSASSA-PKCS1-v1_5', pair.privateKey, over));
      return { id: text(id), client: text(said), authenticator: text(data), signature: text(algorithm === '-7' ? der(signature) : signature) };
    },
  };
}
type Device = Awaited<ReturnType<typeof authenticator>>;

async function add(who: Person, device: Device, lie: Lie = {}) {
  const start = await post('/account/passkeys/start', { current: 'right horse' }, who.cookie);
  expect(start.status).toBe(200);
  const { challenge } = (await start.json()) as { challenge: string };
  return (await post('/account/passkeys', await device.create(challenge, lie), `${who.cookie}; ${cookieOf(start, CHALLENGE_COOKIE)}`)).headers.get('location');
}
async function signIn(device: Device, lie: Lie = {}) {
  const start = await post('/passkey/start', {});
  const { challenge } = (await start.json()) as { challenge: string };
  const held = cookieOf(start, CHALLENGE_COOKIE);
  const answer = await device.get(challenge, lie);
  return { res: await post('/passkey/finish', answer, held), answer, held };
}
const signedIn = async (res: Response) => {
  const cookie = cookieOf(res, SESSION_COOKIE);
  if (!cookie) return null;
  const ctx = createExecutionContext();
  const page = await app.fetch(new Request(`${ORIGIN}/account`, { headers: { cookie }, redirect: 'manual' }), env, ctx);
  await waitOnExecutionContext(ctx);
  return page.status === 200 ? (await rows<{ u: string }>('SELECT u.username AS u FROM sessions s JOIN users u ON u.id = s.user_id ORDER BY s.rowid DESC LIMIT 1'))[0]!.u : null;
};

describe('a passkey', () => {
  it.each(['-7', '-257'] as const)('is added with the password and then signs its own account in (algorithm %s)', async (algorithm) => {
    const asha = await person('asha');
    await person('ravi');
    const phone = await authenticator(algorithm);
    expect(await add(asha, phone)).toBe('/account?passkey=added#passkeys');
    const { res } = await signIn(phone);
    expect(res.headers.get('location')).toBe('/');
    expect(await signedIn(res)).toBe('asha');
  });

  it('answers once: the same answer again, or an older challenge, signs in nobody', async () => {
    const asha = await person('asha');
    const phone = await authenticator();
    await add(asha, phone);
    const first = await signIn(phone);
    expect(await signedIn(first.res)).toBe('asha');
    const again = await post('/passkey/finish', first.answer, first.held);
    expect(again.headers.get('location')).toBe('/login?passkey=failed');
    expect(await signedIn(again)).toBeNull();
    const [{ at }] = (await rows<{ at: number }>('SELECT used_at AS at FROM passkeys')) as [{ at: number }];
    expect(await usePasskey(env.DB, phone.id, at)).toBe(false);
    expect(await usePasskey(env.DB, phone.id, at + 1)).toBe(true);
  });

  it('is refused for another site, another page’s challenge, a locked device, or a signature by any other key', async () => {
    const asha = await person('asha');
    const phone = await authenticator();
    await add(asha, phone);
    const lies: Lie[] = [
      { origin: 'https://evil.example' }, { origin: 'http://books.example' }, { rp: 'evil.example' }, { flags: 0x01 }, { flags: 0x04 },
      { type: 'webauthn.create' }, { challenge: text(new Uint8Array(32)) }, { crossOrigin: true },
    ];
    for (const lie of lies) expect(await signedIn((await signIn(phone, lie)).res), JSON.stringify(lie)).toBeNull();
    const thief = { ...(await authenticator()) };
    const start = await post('/passkey/start', {});
    const forged = { ...(await thief.get(((await start.json()) as { challenge: string }).challenge)), id: phone.id };
    expect(await signedIn(await post('/passkey/finish', forged, cookieOf(start, CHALLENGE_COOKIE)))).toBeNull();
    expect(await signedIn((await signIn(phone)).res)).toBe('asha'); // none of it spent the passkey
  });

  it('reads nothing from the database without a challenge this instance made', async () => {
    const phone = await authenticator();
    const prepare = vi.spyOn(env.DB, 'prepare');
    const batch = vi.spyOn(env.DB, 'batch');
    for (const held of ['', `${CHALLENGE_COOKIE}=${'a'.repeat(43)}.${Date.now()}.${'b'.repeat(43)}`]) {
      expect((await post('/passkey/finish', await phone.get('a'.repeat(43)), held)).headers.get('location')).toBe('/login?passkey=failed');
    }
    for (const junk of [{}, { id: 'x' }, { id: "'; DROP" }]) await post('/passkey/finish', junk as Record<string, string>, cookieOf(await post('/passkey/start', {}), CHALLENGE_COOKIE));
    expect(prepare).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
  });

  it('ends with a new password or Sign out other devices, and with the account', async () => {
    const asha = await person('asha');
    const phone = await authenticator();
    await add(asha, phone);
    await signOutOtherDevices(env.DB, asha.id);
    expect(await signedIn((await signIn(phone)).res)).toBeNull();
    const ravi = await person('ravi');
    const other = await authenticator();
    await add(ravi, other);
    await deleteUser(env.DB, ravi.id);
    expect(await signedIn((await signIn(other)).res)).toBeNull();
    expect(await rows('SELECT * FROM passkeys WHERE user_id = ?1', ravi.id)).toEqual([]);
  });
});

describe('adding and removing', () => {
  it('needs the password, under the login throttle', async () => {
    const asha = await person('asha');
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) statuses.push((await post('/account/passkeys/start', { current: 'wrong' }, asha.cookie)).status);
    expect(statuses).toEqual([...Array(10).fill(403), 429]);
  });

  it('takes a challenge made for this account’s adding, and no other', async () => {
    const asha = await person('asha');
    const ravi = await person('ravi');
    const phone = await authenticator();
    const theirs = await post('/account/passkeys/start', { current: 'right horse' }, ravi.cookie);
    const login = await post('/passkey/start', {});
    for (const start of [theirs, login]) {
      const answer = await phone.create(((await start.json()) as { challenge: string }).challenge);
      expect((await post('/account/passkeys', answer, `${asha.cookie}; ${cookieOf(start, CHALLENGE_COOKIE)}`)).headers.get('location')).toBe('/account?passkey=failed#passkeys');
    }
    for (const lie of [{ origin: 'https://evil.example' }, { rp: 'evil.example' }, { flags: 0x41 }, { flags: 0x05 }]) expect(await add(asha, phone, lie)).toContain('failed');
    expect(await rows('SELECT * FROM passkeys')).toEqual([]);
  });

  it('never takes over an id already here, stops at the most an account can hold, and removes only one’s own', async () => {
    const asha = await person('asha');
    const ravi = await person('ravi');
    const phone = await authenticator();
    await add(asha, phone);
    expect(await add(ravi, phone)).toContain('full');
    await post('/account/passkeys/remove', { id: phone.id }, ravi.cookie);
    expect(await signedIn((await signIn(phone)).res)).toBe('asha');
    await env.DB.batch(
      Array.from({ length: MAX_PASSKEYS - 1 }, (_, i) =>
        env.DB.prepare("INSERT INTO passkeys (id, user_id, session_key, generation, public_key, algorithm) SELECT ?1, id, session_key, session_generation, 'x', '-7' FROM users WHERE id = ?2").bind(`filler-${i}`, asha.id),
      ),
    );
    expect(await add(asha, await authenticator())).toContain('full');
    await post('/account/passkeys/remove', { id: phone.id }, asha.cookie);
    expect(await signedIn((await signIn(phone)).res)).toBeNull();
  });
});

describe('the parts', () => {
  it('a challenge lasts five minutes and only for what it was made for', async () => {
    const made = await newChallenge('secret', 'sign-in', 1_800_000_000_000);
    const read = (secret: string, purpose: 'sign-in' | `add:${string}`, later: number, cookie = made.cookie) => readChallenge(secret, purpose, cookie, 1_800_000_000_000 + later);
    expect((await read('secret', 'sign-in', 299_000))?.challenge).toBe(made.challenge);
    expect(await read('secret', 'sign-in', 301_000)).toBeNull();
    expect(await read('secret', 'sign-in', -1)).toBeNull();
    expect(await read('other', 'sign-in', 0)).toBeNull();
    expect(await read('secret', 'add:1:k', 0)).toBeNull();
    expect(await read('secret', 'sign-in', 0, made.cookie.replace('1800000000000', '1800000000001'))).toBeNull();
  });

  it('reads DER signatures exactly, short integers included, and refuses anything else', async () => {
    const raw = crypto.getRandomValues(new Uint8Array(64));
    raw[0] = 0; raw[1] = 0; raw[2] = 5; raw[32] = 0xff;
    expect(rawSignature(der(raw))).toEqual(raw);
    const good = der(raw);
    for (const bad of [new Uint8Array(), good.subarray(0, 20), concat(good, new Uint8Array([0])), concat(new Uint8Array([0x31]), good.subarray(1))]) expect(rawSignature(bad)).toBeNull();
  });
});
