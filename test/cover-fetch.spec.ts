// fetchCover()'s size rule (src/lib/covers.ts): a cover over 5 MB is refused before it is read — by the length the
// host declares, or else the moment the body passes the cap — never buffered whole and then measured. The Worker and
// the laptop scripts (backfill, record covers) fetch through the same function, so both keep the cap.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:test';
import { createLibrary } from '../src/db/queries';
import { fetchCover, isLocalInstance, isRefusedCoverHost } from '../src/lib/covers';
import { jpegBytes } from './fetch-mock';
import { as, member, rows } from './member-helpers';

const MB = 1024 * 1024;
const CHUNK = 64 * 1024;

/** A JPEG-typed answer of `bytes` bytes, streamed 64 KB at a time; `pulled` counts what the reader took from it. */
function serves(bytes: number, headers: Record<string, string> = {}) {
  const pulled = { bytes: 0, cancelled: false };
  vi.stubGlobal('fetch', async () => {
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= bytes) return controller.close();
        const n = Math.min(CHUNK, bytes - sent);
        const chunk = new Uint8Array(n).fill(7);
        if (sent === 0) chunk.set([0xff, 0xd8, 0xff]); // it opens as a JPEG: a cover is kept by what its bytes say
        controller.enqueue(chunk);
        sent += n;
        pulled.bytes = sent;
      },
      cancel() {
        pulled.cancelled = true;
      },
    });
    return new Response(stream, { headers: { 'content-type': 'image/jpeg', ...headers } });
  });
  return pulled;
}

afterEach(() => vi.unstubAllGlobals());

describe('fetchCover and a cover’s size', () => {
  it('reads a cover of a plausible size whole, as the bytes came', async () => {
    const pulled = serves(1 * MB);
    const got = await fetchCover('https://covers.example/big.jpg');
    expect(got?.contentType).toBe('image/jpeg');
    expect(got?.body.byteLength).toBe(1 * MB);
    expect(new Uint8Array(got!.body).subarray(3).every((b) => b === 7)).toBe(true);
    expect(pulled.bytes).toBe(1 * MB);
  });

  it('refuses a body that passes 5 MB as it streams, pulling no more than the cap and a chunk or two', async () => {
    const pulled = serves(12 * MB);
    expect(await fetchCover('https://covers.example/huge.jpg')).toBeNull();
    expect(pulled.bytes).toBeGreaterThan(5 * MB); // it did read up to the cap before refusing
    expect(pulled.bytes).toBeLessThanOrEqual(5 * MB + 4 * CHUNK); // and no further: the rest of the 12 MB stayed on the host
    expect(pulled.cancelled).toBe(true);
  });

  it('refuses a declared length over 5 MB without reading the body', async () => {
    const pulled = serves(12 * MB, { 'content-length': String(12 * MB) });
    expect(await fetchCover('https://covers.example/huge.jpg')).toBeNull();
    expect(pulled.bytes).toBeLessThanOrEqual(CHUNK); // the one chunk a stream primes itself with; nothing was read from it
  });

  it('believes the body over a declared length that understates it', async () => {
    const pulled = serves(6 * MB, { 'content-length': '1000' });
    expect(await fetchCover('https://covers.example/liar.jpg')).toBeNull();
    expect(pulled.bytes).toBeLessThanOrEqual(5 * MB + 4 * CHUNK);
  });

  it('still refuses a tracking pixel: under 500 bytes is no cover', async () => {
    serves(300);
    expect(await fetchCover('https://covers.example/pixel.jpg')).toBeNull();
  });
});

// ---------- what a cover may be, and where from (the 2026-12-02 security review) ----------

type Asked = { url: string; redirect: unknown };

/** Outbound fetches answered by `answer`, each recorded with the redirect mode it was made in. */
function answers(answer: (url: URL) => Response): Asked[] {
  const asked: Asked[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    asked.push({ url: url.href, redirect: init?.redirect });
    return answer(url);
  });
  return asked;
}

const PNG = () => {
  const bytes = new Uint8Array(900).fill(1);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
};
const text = (s: string) => new TextEncoder().encode(s.padEnd(900, ' '));
const to = (location: string) => new Response(null, { status: 302, headers: { location } });

/** Every spelling of an address by number, this machine, and a name with no dot: none is a host a cover comes from. */
const REFUSED = [
  'http://169.254.169.254/latest/meta-data/',
  'http://127.0.0.1:8787/internal',
  'http://10.0.0.5/admin',
  'https://192.168.1.1/x.jpg',
  'https://1.1.1.1/x.jpg',
  'http://2130706433/x', // 127.0.0.1 as one decimal number
  'http://0x7f000001/x', // as one hex number
  'http://0x7f.0.0.1/x',
  'http://0177.0.0.1/x', // octal
  'http://127.1/x', // two parts
  'http://[::1]/x',
  'http://[::ffff:127.0.0.1]/x', // IPv4-mapped
  'http://[::ffff:7f00:1]/x',
  'http://[fd00::1]:8080/x',
  'http://localhost/x',
  'http://LOCALHOST./x',
  'http://app.localhost/x',
  'http://intranet/x',
  'http://router:8080/x',
];

describe('fetchCover and what the bytes are', () => {
  it('keeps the type the bytes say, never the one declared and never a guess', async () => {
    answers(() => new Response(PNG(), { headers: { 'content-type': 'image/jpeg' } }));
    expect((await fetchCover('https://covers.example/declared-jpeg.png'))?.contentType).toBe('image/png');
    answers(() => new Response(PNG())); // no type declared at all
    expect((await fetchCover('https://covers.example/untyped'))?.contentType).toBe('image/png');
    answers(() => new Response(jpegBytes(900), { headers: { 'content-type': 'image/webp; charset=binary' } }));
    expect((await fetchCover('https://covers.example/declared-webp'))?.contentType).toBe('image/jpeg');
  });

  it('refuses bytes that are no raster image, whatever they are called', async () => {
    for (const [what, response] of [
      ['an untyped answer that is text', () => new Response(text('SECRET-INTERNAL-ANSWER '.repeat(30)))],
      ['a page called a JPEG', () => new Response(text('<!doctype html><script>alert(1)</script>'), { headers: { 'content-type': 'image/jpeg' } })],
      ['an SVG called a PNG', () => new Response(text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), { headers: { 'content-type': 'image/png' } })],
      ['JSON, untyped', () => new Response(text('{"token":"x"}'))],
      ['an image whose host says it is a page', () => new Response(jpegBytes(900), { headers: { 'content-type': 'text/html' } })],
    ] as const) {
      const asked = answers(response);
      expect(await fetchCover('https://covers.example/x'), what).toBeNull();
      expect(asked, what).toHaveLength(1); // negative control: it was fetched, and refused for what came back
    }
  });
});

describe('fetchCover and where a cover may come from', () => {
  it('asks nothing of a host by number, of this machine, or of a name with no dot', async () => {
    const asked = answers(() => new Response(jpegBytes(900), { headers: { 'content-type': 'image/jpeg' } }));
    for (const url of REFUSED) {
      expect(await fetchCover(url), url).toBeNull();
      expect(await fetchCover(url, { followRedirects: false }), url).toBeNull();
    }
    expect(asked).toEqual([]);
    // negative control: a public name is asked, and its cover kept
    expect((await fetchCover('https://covers.example/x.jpg'))?.contentType).toBe('image/jpeg');
    expect((await fetchCover('https://1covers.example./x.jpg'))?.contentType).toBe('image/jpeg');
    expect(asked.map((a) => a.url)).toEqual(['https://covers.example/x.jpg', 'https://1covers.example./x.jpg']);
  });

  it('knows such a host by its name as the URL parser leaves it', () => {
    for (const url of REFUSED) expect(isRefusedCoverHost(new URL(url).hostname), url).toBe(true);
    for (const host of ['covers.example', 'covers.openlibrary.org', 'books.google.com', 'coverartarchive.org', 'ia800.us.archive.org', '1covers.example', 'peer-1.example', 'xn--nxasmq6b.example']) {
      expect(isRefusedCoverHost(host), host).toBe(false);
    }
    // a last label that is a number is an address whatever the parser made of it
    for (const host of ['2130706433', '0x7f000001', 'covers.0x10', 'a.b.1', '']) expect(isRefusedCoverHost(host), host).toBe(true);
  });

  it('lets only a development instance — one served at a loopback address — reach the loopback names, and nothing else by number', async () => {
    expect(['http://127.0.0.1:8817/add', 'http://localhost:8787/', 'http://[::1]:8787/x'].map(isLocalInstance)).toEqual([true, true, true]);
    expect(['https://nalanda.example.workers.dev/', 'https://library.example/', 'http://nalanda.test/', 'http://10.0.0.5/', 'not a url'].map(isLocalInstance)).toEqual([false, false, false, false, false]);
    const asked = answers(() => new Response(jpegBytes(900), { headers: { 'content-type': 'image/jpeg' } }));
    expect(await fetchCover('http://127.0.0.1:8819/cover-1.png', { local: true })).not.toBeNull();
    expect(await fetchCover('http://localhost:8788/covers/x', { local: true, followRedirects: false })).not.toBeNull();
    for (const url of ['http://169.254.169.254/x', 'http://10.0.0.5/x', 'http://2130706434/x', 'http://[::ffff:10.0.0.5]/x', 'http://intranet/x']) {
      expect(await fetchCover(url, { local: true }), url).toBeNull();
    }
    expect(asked.map((a) => a.url)).toEqual(['http://127.0.0.1:8819/cover-1.png', 'http://localhost:8788/covers/x']);
  });

  it('follows a redirect by hand, holding every hop to the same rules', async () => {
    // to a public host: followed, and never by the runtime
    let asked = answers((url) => (url.host === 'covers.example' ? to('https://cdn.example/real.jpg') : new Response(jpegBytes(900))));
    expect((await fetchCover('https://covers.example/x.jpg'))?.contentType).toBe('image/jpeg');
    expect(asked).toEqual([
      { url: 'https://covers.example/x.jpg', redirect: 'manual' },
      { url: 'https://cdn.example/real.jpg', redirect: 'manual' },
    ]);
    // to an address by number, to this machine, to Discogs, off http(s): the second request is never made
    for (const target of ['http://169.254.169.254/latest/meta-data/', 'http://2130706433/x', 'http://[::1]/x', 'http://localhost:8787/x', 'https://i.discogs.com/R-1.jpg', 'ftp://covers.example/x.jpg']) {
      asked = answers((url) => (url.host === 'covers.example' ? to(target) : new Response(jpegBytes(900))));
      expect(await fetchCover('https://covers.example/x.jpg'), target).toBeNull();
      expect(asked.map((a) => a.url), target).toEqual(['https://covers.example/x.jpg']);
    }
    // a relative one resolves against the hop it came from
    asked = answers((url) => (url.pathname === '/x.jpg' ? to('/real.jpg') : new Response(jpegBytes(900))));
    expect(await fetchCover('https://covers.example/x.jpg')).not.toBeNull();
    expect(asked.map((a) => a.url)).toEqual(['https://covers.example/x.jpg', 'https://covers.example/real.jpg']);
  });

  it('gives up after a few hops, and takes none at all for a URL another instance named', async () => {
    let asked = answers((url) => to(`https://covers.example/hop-${Number(url.pathname.slice(5)) + 1}`));
    expect(await fetchCover('https://covers.example/hop-0')).toBeNull();
    expect(asked).toHaveLength(6); // the URL and five redirects
    asked = answers((url) => (url.pathname === '/covers/k' ? to('https://cdn.example/real.jpg') : new Response(jpegBytes(900), { headers: { 'content-type': 'image/jpeg' } })));
    expect(await fetchCover('https://peer.example/covers/k', { followRedirects: false })).toBeNull();
    expect(asked).toEqual([{ url: 'https://peer.example/covers/k', redirect: 'manual' }]);
  });

  it('keeps the Cover Art Archive’s own redirects to the archive’s hosts', async () => {
    const asked = answers((url) =>
      url.host === 'coverartarchive.org' ? to('http://archive.org/download/mbid-x/front.jpg') : url.host === 'archive.org' ? to('https://ia800.us.archive.org/1/front.jpg') : new Response(jpegBytes(900)),
    );
    expect((await fetchCover('https://coverartarchive.org/release/x/front-500'))?.contentType).toBe('image/jpeg');
    expect(asked.map((a) => a.url)).toEqual(['https://coverartarchive.org/release/x/front-500', 'https://archive.org/download/mbid-x/front.jpg', 'https://ia800.us.archive.org/1/front.jpg']);
    const away = answers((url) => (url.host === 'coverartarchive.org' ? to('https://cdn.example/front.jpg') : new Response(jpegBytes(900))));
    expect(await fetchCover('https://coverartarchive.org/release/x/front-500')).toBeNull();
    expect(away).toHaveLength(1);
  });
});

describe('a cover URL typed into an item’s form', () => {
  it('is never fetched from an address by number or this machine: the item is saved without a cover', async () => {
    const asha = await member('asha');
    const shelf = await createLibrary(env.DB, 'Books');
    const asked = answers(() => new Response(text('SECRET-INTERNAL-ANSWER '.repeat(30))));
    for (const coverUrl of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1:8787/internal', 'http://[::1]/x', 'http://2130706433/x', 'http://10.0.0.5/admin']) {
      const res = await as(asha, '/items', { body: { title: `From ${coverUrl}`, libraryId: String(shelf.id), mediaType: 'book', coverUrl } });
      expect(res.status, coverUrl).toBe(302);
    }
    expect(asked).toEqual([]);
    expect(await rows('SELECT count(*) AS items, count(cover_key) AS covers FROM items')).toEqual([{ items: 5, covers: 0 }]);
    // a public host that answers with text and no type is asked — and nothing of it is kept, where it was once a "JPEG"
    const res = await as(asha, '/items', { body: { title: 'Untyped', libraryId: String(shelf.id), mediaType: 'book', coverUrl: 'https://covers.example/secret' } });
    expect(res.status).toBe(302);
    expect(asked.map((a) => a.url)).toEqual(['https://covers.example/secret']);
    expect(await rows('SELECT cover_key FROM items WHERE title = ?1', 'Untyped')).toEqual([{ cover_key: null }]);
    expect((await env.COVERS.list()).objects).toHaveLength(0);
  });
});
