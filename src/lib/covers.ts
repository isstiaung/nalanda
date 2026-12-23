// The R2 code for covers (ARCH.md §13 exit strategy) — with src/lib/fonts.ts, a household's display fonts (§16 #96)
// in the same bucket, the only code that touches the R2 binding.
// Covers are stored as-fetched — no resizing, ever (10 ms CPU budget).
import { fetchWithTimeout, USER_AGENT } from '../env';

/**
 * Raster images only. A cover is served back from this origin, publicly, so a type that can carry script — SVG above
 * all — must never be stored: a connected household's /covers/ is copied here when a recommendation is wanted (§16 #58),
 * and its bytes are theirs to choose.
 */
const COVER_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);

/** What a fetched cover may weigh: 500 bytes to 5 MB. Covers are ~30-100 KB; the cap is for a URL that isn't one. */
const COVER_MAX_BYTES = 5 * 1024 * 1024;
const COVER_MIN_BYTES = 500;

/**
 * A host name as DNS reads it, for every host check here: lower case, and without the trailing dot of a fully
 * qualified name — `i.discogs.com.` is `i.discogs.com`, and a check that compared the spelling let it through.
 */
const normalHost = (hostname: string): string => {
  // walked, not matched: `/\.+$/` re-tries from every dot of a long run that doesn't reach the end — quadratic on a
  // host a member typed
  let end = hostname.length;
  while (end > 0 && hostname[end - 1] === '.') end--;
  return hostname.slice(0, end).toLowerCase();
};

const hostOf = (url: string): string | null => {
  try {
    return normalHost(new URL(url).hostname);
  } catch {
    return null;
  }
};

/**
 * Discogs' images are Restricted Data under its API terms — "limited, personal, non-sublicensable", never passed to a
 * third party — and a stored cover is served on share pages and to connections (ARCH.md §16 #67). So no cover is ever
 * fetched into storage from a Discogs host, whichever path asks: a record's cover comes from the Cover Art Archive.
 */
export function isDiscogsUrl(url: string | null | undefined): boolean {
  const host = url ? hostOf(url) : null;
  return !!host && (host === 'discogs.com' || host.endsWith('.discogs.com'));
}

/**
 * Apple's artwork — the iTunes Search API's, served from mzstatic.com — is licensed only "to promote store content",
 * "proximate to" a store badge that links to the store (ARCH.md §16 #134). A catalogue's cover is neither, so none is
 * fetched into storage from an Apple host either, whichever path asks.
 */
export function isAppleUrl(url: string | null | undefined): boolean {
  const host = url ? hostOf(url) : null;
  return !!host && ['apple.com', 'mzstatic.com'].some((d) => host === d || host.endsWith(`.${d}`));
}

/** A host whose terms keep its images out of storage: Discogs' and Apple's. */
export const isRestrictedCoverUrl = (url: string | null | undefined): boolean => isDiscogsUrl(url) || isAppleUrl(url);

/** The Cover Art Archive and the Internet Archive, where its images live: the only hosts its redirects may lead to. */
const isArchiveHost = (host: string | null) =>
  !!host && (host === 'coverartarchive.org' || host === 'archive.org' || host.endsWith('.archive.org'));
const ARCHIVE_HOPS = 5;

/**
 * A Cover Art Archive URL, its redirects followed by hand: coverartarchive.org answers with a 307 to archive.org, which
 * answers with a 302 to one of its storage hosts. Each hop must stay on those hosts, and is asked over https whatever
 * the redirect says. Anywhere else, or more hops than that, is no cover.
 */
async function fetchFromArchive(url: string): Promise<Response | null> {
  let next = url;
  for (let hop = 0; hop <= ARCHIVE_HOPS; hop++) {
    const at = new URL(next);
    if (!isArchiveHost(normalHost(at.hostname)) || (at.protocol !== 'https:' && at.protocol !== 'http:')) return null;
    at.protocol = 'https:';
    const res = await fetchWithTimeout(at.href, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual' });
    if (res.status < 300 || res.status > 399) return res;
    const location = res.headers.get('location');
    if (!location) return null;
    next = new URL(location, at).href;
  }
  return null;
}

/** This machine by name or number: what a development instance's own address is, and a neighbour's beside it. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a request came to this Worker at a loopback address — `wrangler dev`, the accessibility audit's own servers,
 * two local instances connected in development. Cloudflare routes a deployed Worker by its hostname, which is never
 * one of these, so nothing deployed is ever "local": only such an instance may fetch a cover from a loopback address
 * (`fetchCover`'s `local`).
 */
export function isLocalInstance(requestUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(requestUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * A host no cover is fetched from: an address by number, this machine, or a name with no dot in it. A cover URL is
 * typed by any member, and what the fetch brings back is stored and served to anyone at /covers/, so the host must be
 * a public name — not `169.254.169.254`, `10.0.0.5`, `[::1]`, `[::ffff:127.0.0.1]`, `localhost` or `intranet`. The
 * URL parser has already rewritten every spelling of an IPv4 address (`2130706433`, `0x7f.0.0.1`, `0177.1`, `127.1`)
 * as four decimal numbers; a last label that is a number, hex included, is refused all the same, which is the URL
 * standard's own test for "this host is an IPv4 address" and holds whatever the parser did. `local` lets a
 * development instance (isLocalInstance) reach the loopback names, and nothing else here.
 */
export function isRefusedCoverHost(hostname: string, local = false): boolean {
  const host = normalHost(hostname);
  if (LOOPBACK_HOSTS.has(host)) return !local;
  if (!host || host.startsWith('[') || host.includes(':')) return true; // an IPv6 literal, IPv4-mapped ones among them
  if (host.endsWith('.localhost')) return true;
  const labels = host.split('.');
  if (labels.length < 2) return true; // a single label: a machine on someone's own network, never a public host
  return /^(?:\d+|0x[0-9a-f]*)$/.test(labels[labels.length - 1]!);
}

/** How many redirects a cover's URL may answer with before it is no cover. */
const COVER_HOPS = 5;

/**
 * A cover URL, its redirects followed by hand so every hop is held to the rules the first is: http(s), a host that
 * isn't refused (isRefusedCoverHost), never Discogs. Followed by the runtime, a public address could answer with a
 * redirect to one by number, and only where it ended was ever looked at. `follow: false` takes no redirect at all.
 */
async function fetchPublic(url: string, opts: { follow: boolean; local: boolean }): Promise<Response | null> {
  let next = url;
  for (let hop = 0; hop <= COVER_HOPS; hop++) {
    const at = new URL(next);
    if (at.protocol !== 'https:' && at.protocol !== 'http:') return null;
    if (isRefusedCoverHost(at.hostname, opts.local) || isRestrictedCoverUrl(at.href)) return null; // a redirect to Discogs is still Discogs' image
    const res = await fetchWithTimeout(at.href, { headers: { 'User-Agent': USER_AGENT }, redirect: 'manual' });
    if (res.status < 300 || res.status > 399) return res;
    await res.body?.cancel();
    const location = res.headers.get('location');
    if (!location || !opts.follow) return null;
    next = new URL(location, at).href;
  }
  return null;
}

/**
 * A cover's bytes and type, fetched by the rules every stored cover keeps — or null. Only http(s); only from a public
 * host by name (isRefusedCoverHost); never a Discogs host; redirects followed by hand, a few, each held to the same
 * rules — a Cover Art Archive URL's only to the archive's hosts; 500 bytes to 5 MB; and only bytes that open as a
 * raster image, whose type is then what the bytes say (sniffImageType, as an upload's is) — never what the host
 * declared, and never a guess: an answer with no type used to be stored, and served, as a JPEG whatever it held.
 * `followRedirects: false` for a URL another instance named: its cover is at its own /covers/<uuid>, and following a
 * redirect would let it point this Worker's fetch anywhere. `local` only from a development instance (isLocalInstance).
 * No R2 here, so the laptop scripts fetch by the same rules.
 */
export async function fetchCover(
  url: string | null | undefined,
  opts: { followRedirects?: boolean; local?: boolean } = {},
): Promise<{ body: ArrayBuffer; contentType: string } | null> {
  if (!url || !/^https?:\/\//.test(url) || isRestrictedCoverUrl(url)) return null;
  try {
    const res =
      isArchiveHost(hostOf(url)) && opts.followRedirects !== false
        ? await fetchFromArchive(url)
        : await fetchPublic(url, { follow: opts.followRedirects !== false, local: opts.local === true });
    if (!res?.ok || isRestrictedCoverUrl(res.url)) return null;
    // What the host declares decides nothing that is kept, but it can still say no: a declared type that isn't a
    // raster image is refused unread, and another instance must declare one at all, as it always had to.
    const declared = res.headers.get('content-type');
    if (!declared && opts.followRedirects === false) return null;
    if (declared && !COVER_TYPES.has(declared.split(';')[0]!.trim().toLowerCase())) return null;
    // Sized before it is read: a length the host declares over the cap is refused unread, and the body is pulled a
    // chunk at a time and dropped the moment it passes the cap — never buffered whole and then measured, which let
    // a typed URL to a large file take as much of the Worker's memory as the file had.
    if (Number(res.headers.get('content-length')) > COVER_MAX_BYTES) return null;
    const body = await readUpTo(res.body, COVER_MAX_BYTES);
    // < 500 bytes is a tracking pixel or provider placeholder, not cover art
    if (!body || body.byteLength < COVER_MIN_BYTES) return null;
    // the type is the bytes' own: a page, a JSON answer or an SVG under an image's name is no cover
    const contentType = sniffImageType(new Uint8Array(body, 0, Math.min(16, body.byteLength)));
    if (!contentType || !COVER_TYPES.has(contentType)) return null;
    return { body, contentType };
  } catch {
    return null;
  }
}

/**
 * A body read into one buffer — R2's put() wants a known length — or null once it passes `max`: the stream is
 * cancelled there, so a file of any size costs at most `max` bytes and is never buffered whole.
 */
async function readUpTo(body: ReadableStream<Uint8Array> | null, max: number): Promise<ArrayBuffer | null> {
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out.buffer;
}

export async function storeCover(
  covers: R2Bucket,
  url: string | null | undefined,
  opts: { followRedirects?: boolean; local?: boolean } = {},
): Promise<string | null> {
  const fetched = await fetchCover(url, opts);
  if (!fetched) return null;
  try {
    const key = crypto.randomUUID();
    await covers.put(key, fetched.body, { httpMetadata: { contentType: fetched.contentType } });
    return key;
  } catch {
    return null;
  }
}

/**
 * What an upload may be, and how large. The browser resizes a photo to a few hundred KB (public/app.js); the limit is
 * for a browser that couldn't. Parsing a multipart body and buffering it is CPU work in proportion to its size (§12:
 * 10 ms a request): measured in workerd, 8 MB took about 7 ms before any D1 or R2 call, 4 MB about 4 ms. So 4 MB.
 */
export const UPLOAD_MAX_BYTES = 4 * 1024 * 1024;
export const UPLOAD_MIN_BYTES = 500;

/**
 * The raster type the bytes say they are, or null: JPEG, PNG, GIF, WebP or AVIF by their magic numbers. What a browser
 * declares for an upload is never trusted — an SVG renamed .jpg would be served from this origin as "image/jpeg", and
 * the type is what it says it is, not the extension. Anything else is no cover.
 */
export function sniffImageType(bytes: Uint8Array): string | null {
  const at = (i: number) => bytes[i] ?? -1;
  const ascii = (start: number, text: string) => [...text].every((ch, i) => at(start + i) === ch.charCodeAt(0));
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'image/jpeg';
  if (at(0) === 0x89 && ascii(1, 'PNG') && at(4) === 0x0d && at(5) === 0x0a && at(6) === 0x1a && at(7) === 0x0a) return 'image/png';
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif';
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  if (ascii(4, 'ftyp') && (ascii(8, 'avif') || ascii(8, 'avis'))) return 'image/avif';
  return null;
}

/**
 * A cover someone uploaded — a photo taken on the phone, or a file picked (ARCH.md §16 #73) — stored as it came, under
 * a new key: no resizing here (10 ms CPU; the browser shrank it), the type from the bytes, never from the upload, and
 * the same raster-only rule as a fetched cover. Null for anything that isn't a raster image of a plausible size.
 */
export async function storeUploadedCover(covers: R2Bucket, file: Blob | null | undefined): Promise<string | null> {
  if (!(await isUploadableCover(file))) return null;
  try {
    const body = await file!.arrayBuffer();
    const contentType = sniffImageType(new Uint8Array(body, 0, Math.min(16, body.byteLength)));
    if (!contentType || !COVER_TYPES.has(contentType)) return null;
    const key = crypto.randomUUID();
    await covers.put(key, body, { httpMetadata: { contentType } });
    return key;
  } catch {
    return null;
  }
}

/** Whether an upload would be kept: a plausible size, and bytes that open as a raster image — read from its first 16. */
export async function isUploadableCover(file: Blob | null | undefined): Promise<boolean> {
  if (!file || file.size < UPLOAD_MIN_BYTES || file.size > UPLOAD_MAX_BYTES) return false;
  try {
    const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    const type = sniffImageType(head);
    return !!type && COVER_TYPES.has(type);
  } catch {
    return false;
  }
}

export async function deleteCover(covers: R2Bucket, key: string | null | undefined): Promise<void> {
  if (!key) return;
  try {
    await covers.delete(key);
  } catch {
    // best-effort cleanup; an orphaned 30 KB object is not worth failing a request over
  }
}

export async function serveCover(covers: R2Bucket, key: string): Promise<Response> {
  const object = await covers.get(key);
  if (!object) return new Response('Not found', { status: 404 });
  // the bucket holds the household's display fonts too (§16 #96): those are served at /fonts/, never as a cover
  if (object.httpMetadata?.contentType?.startsWith('font/')) {
    await object.body.cancel();
    return new Response('Not found', { status: 404 });
  }
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  // Keys are immutable UUIDs — replacing a cover mints a new key.
  headers.set('cache-control', 'public, max-age=31536000, immutable');
  // An image and nothing else, even one stored before only raster types were kept: no script, no document
  headers.set('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  return new Response(object.body, { headers });
}
