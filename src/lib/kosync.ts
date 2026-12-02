// KOReader progress sync (ARCH.md §16 #116): what the "kosync" protocol's fields become here. Pure but for WebCrypto:
// no D1, no fetch. The routes are src/routes/kosync.ts (the device's) and src/routes/koreader.tsx (the member's).
//
// KOReader names a book by a hash of its file and says how far through it the reader is, as a fraction; it never
// sends a title. Its password travels as the MD5, in hex, of what was typed on the device. So a device made on the
// Account page is given a generated username and password, and what is kept is the SHA-256 of that MD5 — a
// high-entropy secret, so one fast hash is enough and PBKDF2 would only spend the 10 ms a sync has.
import { MAX_PROGRESS_PAGE } from './progress';
import { cleanVisibleText } from './names';

/** KOReader devices a member may have. */
export const MAX_KOSYNC_DEVICES = 10;
/** What a member calls a device ("Kobo"), in characters (code points). Defined here: there is no shared limits module on this branch. */
export const MAX_KOSYNC_DEVICE_NAME = 40;
/** Books a member's devices may have reported. Past it, a new one takes the place of the unlinked one synced longest ago. */
export const MAX_KOSYNC_DOCUMENTS = 200;
/** A document's name — an MD5 in hex from KOReader; anything else short and printable is kept as it came. */
export const MAX_KOSYNC_DOCUMENT = 64;
/** KOReader's position string (an XPointer, or a page number): opaque, handed back as it came, so never cut — longer is refused. */
export const MAX_KOSYNC_PROGRESS = 1024;
/** The model name a device gives ("Kobo_libra_2"), in characters, after cleaning. */
export const MAX_KOSYNC_MODEL = 60;
/** A device's own id (hex from KOReader). */
export const MAX_KOSYNC_DEVICE_ID = 64;
/** The sync username as a request may send it, before it is looked up or counted. */
export const MAX_KOSYNC_USERNAME = 64;
/** A request's body: a progress report is a few hundred bytes. */
export const MAX_KOSYNC_BODY_BYTES = 4096;

/** Failed PUTs a sync username may make in a window before every request naming it is refused. */
export const KOSYNC_NAME_LIMIT = 5;
/** Failed PUTs an address (an IPv4 address, an IPv6 /64) may make in a window: four readers with stale passwords in one house. */
export const KOSYNC_ADDRESS_LIMIT = 20;
/** Failed PUTs the instance records in a window, whoever sent them: what bounds the table and the day's writes. */
export const KOSYNC_CEILING = 30;
export const KOSYNC_WINDOW_MINUTES = 60;

/** Typed on an e-reader's keyboard, so: lower case only, and nothing that looks like something else (no 0/o, 1/l/i). */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // 31
const USERNAME_LENGTH = 10; // ~49 bits: unique, not secret
const PASSWORD_LENGTH = 20; // ~99 bits

function randomText(length: number): string {
  let out = '';
  while (out.length < length) {
    // a byte under 248 = 31 × 8 is uniform over the alphabet; the rest are thrown away
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < 248 && out.length < length) out += ALPHABET[b % 31];
    }
  }
  return out;
}

export const newSyncUsername = (): string => randomText(USERNAME_LENGTH);
export const newSyncPassword = (): string => randomText(PASSWORD_LENGTH);

const hex = (digest: ArrayBuffer) => [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');

/** What KOReader sends as `x-auth-key` for a password: its MD5, hex. Not in WebCrypto's standard set; workerd has it. */
export async function md5Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest('MD5', new TextEncoder().encode(text)));
}

/**
 * What is kept, and looked up, for an `x-auth-key`: the SHA-256, hex, of the 32 hex digits, lower case. Anything that
 * is not 32 hex digits hashes to '' — which no row holds — so a malformed key is a wrong key, no more.
 */
export async function hashSyncKey(key: string | undefined | null): Promise<string> {
  const k = (key ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(k)) return '';
  return hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(k)));
}

/** The sync username as it is looked up and counted: trimmed, lower case, cut by code points. */
export function syncUsername(raw: string | undefined | null): string {
  return [...(raw ?? '').trim().toLowerCase()].slice(0, MAX_KOSYNC_USERNAME).join('');
}

/** A device's name as its owner typed it: cleaned as a display name is (control and bidi characters out), cut by code points. */
export const cleanDeviceName = (raw: unknown): string | null => (typeof raw === 'string' ? cleanVisibleText(raw, MAX_KOSYNC_DEVICE_NAME) : null);

/** The reference server's test for a key field: a non-empty string with no colon (its Redis key separator). Ours adds a length and no control characters. */
export function documentKey(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw || raw.includes(':')) return null;
  if ([...raw].length > MAX_KOSYNC_DOCUMENT || /[\p{Cc}\p{Cf}\s]/u.test(raw)) return null;
  return raw;
}

export type SyncReport = { document: string; progress: string; percentage: number; device: string; deviceId: string };

/**
 * A progress report's body. `'document'` when the document is missing or no key (the reference server's 2004),
 * `'fields'` when anything else it needs is (2003): a percentage that is a number, a progress, a device. Liberal
 * otherwise: a number sent as a string is a number, a page number sent for `progress` is its digits, a percentage
 * outside 0–1 is brought inside, and unknown fields are ignored.
 */
export function parseReport(body: unknown): SyncReport | 'document' | 'fields' {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'fields';
  const b = body as Record<string, unknown>;
  const document = documentKey(b['document']);
  if (!document) return 'document';
  const pct = typeof b['percentage'] === 'number' ? b['percentage'] : typeof b['percentage'] === 'string' && b['percentage'].trim() !== '' ? Number(b['percentage']) : NaN;
  const progress = typeof b['progress'] === 'string' ? b['progress'] : typeof b['progress'] === 'number' && Number.isFinite(b['progress']) ? String(b['progress']) : '';
  const device = typeof b['device'] === 'string' ? cleanVisibleText(b['device'], MAX_KOSYNC_MODEL) : null;
  if (!Number.isFinite(pct) || !progress || progress.length > MAX_KOSYNC_PROGRESS || !device) return 'fields';
  const rawId = typeof b['device_id'] === 'string' ? b['device_id'] : '';
  const deviceId = /^[\w.-]*$/.test(rawId) ? rawId.slice(0, MAX_KOSYNC_DEVICE_ID) : '';
  return { document, progress, percentage: Math.min(1, Math.max(0, pct)), device, deviceId };
}

/**
 * The page a fraction of a book is: rounded, never past the book's last page, and null when there is nothing to
 * record — no page count, or a book only just opened (under half a page in).
 */
export function pageOf(percentage: number, length: number | null): number | null {
  if (!length || length <= 0 || !Number.isFinite(percentage)) return null;
  const page = Math.round(Math.min(1, Math.max(0, percentage)) * length);
  return page >= 1 ? Math.min(page, length, MAX_PROGRESS_PAGE) : null;
}
