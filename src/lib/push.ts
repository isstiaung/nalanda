// Web Push, sending only (ARCH.md §16 #130): an empty message that wakes one device's service worker, which then asks
// this instance what is due and shows it (public/sw.js). No title, name or date goes through the push service, not even
// encrypted, so nothing here needs the subscription's keys: only its address, and this instance's VAPID signature.
//
// Reminders exist exactly when PUSH_PRIVATE_KEY holds a P-256 private JWK (`npm run push:keygen`), as connections do
// with theirs. No D1 here.
import { b64url } from './auth';

export type PushKey = { privateKey: CryptoKey; /** the applicationServerKey a browser subscribes with */ publicKey: string };

const keys = new Map<string, Promise<PushKey | null>>();

export function loadPushKey(secret: string | undefined): Promise<PushKey | null> {
  if (!secret?.trim()) return Promise.resolve(null);
  let pending = keys.get(secret);
  if (!pending) {
    pending = parsePushKey(secret);
    keys.set(secret, pending);
  }
  return pending;
}

async function parsePushKey(secret: string): Promise<PushKey | null> {
  try {
    const { kty, crv, x, y, d } = JSON.parse(secret) as Record<string, string>;
    const privateKey = await crypto.subtle.importKey('jwk', { kty, crv, x, y, d } as JsonWebKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { privateKey, publicKey: b64url.encode(new Uint8Array([4, ...b64url.decode(x!), ...b64url.decode(y!)])) };
  } catch {
    console.error('PUSH_PRIVATE_KEY is not a P-256 private JWK; reminders stay off.'); // never the value
    return null;
  }
}

/** The push services browsers use. A member's browser names the address, so it is held to these: never any host at all. */
const SERVICES = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];
const MAX_ENDPOINT = 1_000;

export function pushEndpoint(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > MAX_ENDPOINT) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const plain = url.protocol === 'https:' && !url.port && !url.username && !url.password;
  return plain && SERVICES.some((s) => s.test(url.hostname)) ? url.href : null;
}

const TOKEN_SECONDS = 12 * 60 * 60;
const TIMEOUT_MS = 5_000;

/** RFC 8292: who is sending — this instance's own address, which the push service already ties to the subscription. */
async function authorization(key: PushKey, endpoint: string, origin: string, now: number): Promise<string> {
  const part = (value: unknown) => b64url.encode(new TextEncoder().encode(JSON.stringify(value)));
  const claims = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + TOKEN_SECONDS, sub: origin })}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(claims));
  return `vapid t=${claims}.${b64url.encode(new Uint8Array(signature))}, k=${key.publicKey}`;
}

/** Wakes one device. `gone`: the browser dropped the subscription, and it is never good again. */
export async function wake(key: PushKey, to: { endpoint: string; origin: string }, now: number = Date.now()): Promise<'sent' | 'gone' | 'failed'> {
  try {
    const res = await fetch(to.endpoint, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      // held half a day for a phone that is off; `due` replaces an unread one still waiting
      headers: { Authorization: await authorization(key, to.endpoint, to.origin, now), TTL: '43200', Urgency: 'normal', Topic: 'due', 'Content-Length': '0' },
    });
    await res.body?.cancel();
    if (res.ok) return 'sent';
    return res.status === 404 || res.status === 410 ? 'gone' : 'failed';
  } catch {
    return 'failed';
  }
}
