// Passkeys (ARCH.md §16 #131): what a browser's WebAuthn answer has to prove, checked with WebCrypto alone — no
// package, no CBOR: a new passkey's public key comes as the SPKI the browser already unpacks (`getPublicKey()`), and
// attestation, which would say what made it, is never asked for. No D1 here.
import { b64url } from './auth';

const enc = new TextEncoder();

/** What a challenge is for: signing in, or adding a passkey to one account. One made for either never passes for the other. */
export type ChallengeFor = 'sign-in' | `add:${string}`;

export const CHALLENGE_COOKIE = 'nalanda_passkey';
export const CHALLENGE_SECONDS = 5 * 60;

const hmacKey = (secret: string) => crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
// colons, as every stamp made with this secret has, so none is ever a session's signature
const signed = (purpose: ChallengeFor, nonce: string, at: string) => enc.encode(`passkey:${purpose}:${nonce}:${at}`);

/**
 * A challenge, and the cookie value that says this instance made it, when and for what. Nothing is stored: `at` moves
 * the passkey's own mark on when it is used (usePasskey()), so an answer signs in once.
 */
export async function newChallenge(secret: string, purpose: ChallengeFor, now: number = Date.now()): Promise<{ challenge: string; cookie: string }> {
  const nonce = b64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  const mac = await crypto.subtle.sign('HMAC', await hmacKey(secret), signed(purpose, nonce, String(now)));
  return { challenge: nonce, cookie: `${nonce}.${now}.${b64url.encode(mac)}` };
}

export async function readChallenge(secret: string, purpose: ChallengeFor, cookie: string | undefined, now: number = Date.now()): Promise<{ challenge: string; at: number } | null> {
  const parts = /^([A-Za-z0-9_-]{43})\.(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(cookie ?? '');
  if (!parts) return null;
  const [, nonce, at, mac] = parts as unknown as [string, string, string, string];
  const age = now - Number(at);
  if (age < 0 || age > CHALLENGE_SECONDS * 1000) return null;
  const genuine = await crypto.subtle.verify('HMAC', await hmacKey(secret), b64url.decode(mac), signed(purpose, nonce, at));
  return genuine ? { challenge: nonce, at: Number(at) } : null;
}

const MAX_FIELD = 4_096;
export const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1366}$/; // up to 1,023 bytes, the specification's most

function bytes(raw: unknown): Uint8Array | null {
  return typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_FIELD && /^[A-Za-z0-9_-]+$/.test(raw) ? b64url.decode(raw) : null;
}

const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const sha256 = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04; // unlocked with a finger, a face or a PIN: the passkey stands in for the password
const HAS_CREDENTIAL = 0x40;

/** What both answers must say: this challenge, made for this page's own address, by a device its owner unlocked. */
async function answered(kind: 'webauthn.create' | 'webauthn.get', client: Uint8Array, authenticator: Uint8Array, challenge: string, origin: string): Promise<boolean> {
  let said: Record<string, unknown>;
  try {
    said = JSON.parse(new TextDecoder().decode(client)) as Record<string, unknown>;
  } catch {
    return false;
  }
  if (!said || said.type !== kind || said.challenge !== challenge || said.origin !== origin || said.crossOrigin === true) return false;
  if (authenticator.length < 37) return false;
  const needs = USER_PRESENT | USER_VERIFIED;
  return same(authenticator.subarray(0, 32), await sha256(enc.encode(new URL(origin).hostname))) && (authenticator[32]! & needs) === needs;
}

/** COSE's names for the two signatures browsers' passkeys use: P-256 nearly everywhere, RSA from Windows Hello. */
export const ALGORITHMS = { '-7': { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }, '-257': { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } } as const;
export type Algorithm = keyof typeof ALGORITHMS;
export const isAlgorithm = (raw: unknown): raw is Algorithm => typeof raw === 'string' && Object.hasOwn(ALGORITHMS, raw);

const importKey = (publicKey: string, algorithm: Algorithm) => crypto.subtle.importKey('spki', b64url.decode(publicKey), ALGORITHMS[algorithm], false, ['verify']);

export type NewPasskey = { id: string; publicKey: string; algorithm: Algorithm };

export async function verifyNewPasskey(form: Record<string, unknown>, challenge: string, origin: string): Promise<NewPasskey | null> {
  const { id, publicKey, algorithm } = form;
  const client = bytes(form['client']);
  const authenticator = bytes(form['authenticator']);
  if (!client || !authenticator || !bytes(publicKey) || typeof id !== 'string' || !CREDENTIAL_ID.test(id) || !isAlgorithm(algorithm)) return null;
  if (!(await answered('webauthn.create', client, authenticator, challenge, origin))) return null;
  // the id as the authenticator states it: 16 bytes naming its model, two of length, then the id itself
  const length = ((authenticator[53] ?? 0) << 8) | (authenticator[54] ?? 0);
  if (!(authenticator[32]! & HAS_CREDENTIAL) || b64url.encode(authenticator.subarray(55, 55 + length)) !== id) return null;
  try {
    await importKey(publicKey as string, algorithm); // a key that can't be read now would never sign anyone in
  } catch {
    return null;
  }
  return { id, publicKey: publicKey as string, algorithm };
}

/** An ECDSA signature as authenticators send it (DER: two integers) into the 64 bytes WebCrypto reads. */
export function rawSignature(der: Uint8Array): Uint8Array | null {
  if (der[0] !== 0x30 || der[1] !== der.length - 2) return null;
  const raw = new Uint8Array(64);
  let at = 2;
  for (const end of [32, 64]) {
    const length = der[at + 1];
    if (der[at] !== 0x02 || !length || at + 2 + length > der.length) return null;
    let value = der.subarray(at + 2, at + 2 + length);
    while (value.length > 1 && value[0] === 0) value = value.subarray(1);
    if (value.length > 32) return null;
    raw.set(value, end - value.length);
    at += 2 + length;
  }
  return at === der.length ? raw : null;
}

export async function verifySignIn(form: Record<string, unknown>, passkey: { publicKey: string; algorithm: Algorithm }, challenge: string, origin: string): Promise<boolean> {
  const client = bytes(form['client']);
  const authenticator = bytes(form['authenticator']);
  const signature = bytes(form['signature']);
  if (!client || !authenticator || !signature) return false;
  if (!(await answered('webauthn.get', client, authenticator, challenge, origin))) return false;
  const raw = passkey.algorithm === '-7' ? rawSignature(signature) : signature;
  if (!raw) return false;
  const over = new Uint8Array(authenticator.length + 32);
  over.set(authenticator);
  over.set(await sha256(client), authenticator.length);
  return crypto.subtle.verify(ALGORITHMS[passkey.algorithm], await importKey(passkey.publicKey, passkey.algorithm), raw, over);
}
