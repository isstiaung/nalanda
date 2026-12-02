// A stocktake's report (ARCH.md §16 #112) is asked for by public/stocktake.js: the walk's barcodes posted to
// POST /libraries/:id/stocktake/report a part at a time, the last part told which items the earlier ones found. That
// loop has no DOM in it. This runs the script against the Worker with just enough browser around it, as
// test/scan-batch-browser.spec.ts runs scan-review.js: the page has no stocktake section, so only the loop and the
// store attach, and fetch goes to the app.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { createItem, createLibrary } from '../src/db/queries';
import { scanQueueOwner } from '../src/lib/auth';
import app from '../src/index';
import { member, type Member } from './member-helpers';

type Run = { parts: string[]; seen: number[]; sent: number; failed: { at: number; kind: 'offline' | 'signedOut' | 'refused'; why: string } | null };
type Stocktake = {
  normalize: (raw: unknown) => string | null;
  split: (codes: string[], size: number) => string[][];
  list: () => Promise<unknown[]>;
  add: (raw: string, opts: { scope: string; path: string; limit: number }) => Promise<{ added: boolean; count: number; why: string }>;
  run: (opts: { url: string; codes: string[]; location: string; scanOwner: string; size: number; onPart?: (sent: number, total: number) => void; fetch?: typeof fetch }) => Promise<Run>;
};
type Posted = { codes: string[]; location: string | null; scanOwner: string; last: boolean; seen?: number[] };
const browser = globalThis as unknown as { window: { nalandaStocktake: Stocktake; nalandaScanQueue?: { mine: () => boolean } }; indexedDB?: unknown };
let stocktake: Stocktake;

beforeAll(async () => {
  Object.assign(globalThis, { document: { getElementById: () => null, querySelector: () => null, addEventListener: () => {} }, window: {} });
  // @ts-expect-error -- a browser script with no types, run here for the loop it attaches to the page
  await import('../public/stocktake.js');
  stocktake = browser.window.nalandaStocktake;
});

const isbn = (i: number) => `97800004${String(i).padStart(5, '0')}`;

/** A fetch that carries the app's own requests to the Worker as `who`, recording each part as posted. */
function toApp(who: Member, posted: Posted[], opts: { signedOutAt?: number; offlineAt?: number } = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const n = posted.length;
    posted.push(JSON.parse(String(init.body)) as Posted);
    if (n === opts.offlineAt) throw new TypeError('Failed to fetch');
    if (n === opts.signedOutAt) return { type: 'opaqueredirect', status: 0, ok: false } as unknown as Response;
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request(new URL(String(input), 'http://nalanda.test'), { ...init, headers: { ...(init.headers as object), cookie: who.cookie, origin: 'http://nalanda.test' } }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    return res;
  }) as typeof fetch;
}

const rowsOf = (html: string, name: string) => {
  const at = html.indexOf(`data-group="${name}"`);
  return at < 0 ? null : [...html.slice(at, html.indexOf('</section>', at)).matchAll(/<li [^>]*>[\s\S]*?<\/li>/g)].length;
};

describe('the walk, before it is sent', () => {
  it('takes a barcode as scanned or an ISBN-10 as typed, and nothing else', () => {
    expect(stocktake.normalize(' 978-0-306-40615-7 ')).toBe('9780306406157');
    expect(stocktake.normalize('0-8044-2957-x')).toBe('080442957X');
    expect(stocktake.normalize('12345678')).toBe('12345678');
    for (const no of ['', '1234567', '123456789012345', 'X123456789', '<b>', null, undefined]) expect(stocktake.normalize(no), String(no)).toBeNull();
  });

  it('splits into parts in order, a barcode once — and a walk of nothing is still one part', () => {
    const codes = Array.from({ length: 5 }, (_, i) => isbn(i));
    expect(stocktake.split([...codes, codes[1]!], 2)).toEqual([[codes[0], codes[1]], [codes[2], codes[3]], [codes[4]]]);
    expect(stocktake.split(codes, 500)).toEqual([codes]);
    expect(stocktake.split([], 500)).toEqual([[]]);
  });

  it('holds nothing where there is no storage, and nothing for a device whose stamp is someone else’s', async () => {
    expect(await stocktake.add(isbn(1), { scope: '1|', path: '/libraries/1/stocktake', limit: 10 })).toEqual({ added: false, count: 0, why: 'unsupported' });
    browser.indexedDB = {}; // storage, but no stamp of this account on the device (scan-queue.js's mine())
    try {
      expect(await stocktake.add(isbn(1), { scope: '1|', path: '/libraries/1/stocktake', limit: 10 })).toEqual({ added: false, count: 0, why: 'nobody' });
      browser.window.nalandaScanQueue = { mine: () => false };
      expect(await stocktake.add(isbn(1), { scope: '1|', path: '/libraries/1/stocktake', limit: 10 })).toEqual({ added: false, count: 0, why: 'nobody' });
      expect(await stocktake.list()).toEqual([]);
    } finally {
      delete browser.indexedDB;
      delete browser.window.nalandaScanQueue;
    }
  });
});

describe('"Show the report", run against the app', () => {
  it('posts a part at a time, tells the last part what the others found, and only the last says what is missing', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const ids: number[] = [];
    for (let i = 0; i < 6; i++) ids.push((await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: `Book ${i}`, isbn13: isbn(i), details: '{}' })).id);
    const codes = [isbn(0), isbn(1), isbn(2), isbn(90), isbn(4)]; // Book 3 and Book 5 are never scanned
    const posted: Posted[] = [];
    const progress: Array<[number, number]> = [];
    const result = await stocktake.run({
      url: `/libraries/${shelf.id}/stocktake/report`,
      codes,
      location: '',
      scanOwner: await scanQueueOwner(env.SESSION_SECRET, ravi),
      size: 2,
      fetch: toApp(ravi, posted),
      onPart: (sent, total) => void progress.push([sent, total]),
    });
    expect(result.failed).toBeNull();
    expect(posted.map((p) => p.codes)).toEqual([[isbn(0), isbn(1)], [isbn(2), isbn(90)], [isbn(4)]]);
    expect(posted.map((p) => p.last)).toEqual([false, false, true]);
    expect(posted.map((p) => p.location)).toEqual([null, null, null]);
    expect(posted[0]!.seen).toBeUndefined();
    expect(posted[2]!.seen).toEqual([ids[0], ids[1], ids[2]]);
    expect(progress).toEqual([[2, 5], [4, 5], [5, 5]]);
    expect(result.sent).toBe(5);
    expect(result.seen).toEqual([ids[0], ids[1], ids[2], ids[4]]);
    expect(result.parts).toHaveLength(3);
    expect(result.parts.map((p) => rowsOf(p, 'here'))).toEqual([2, 1, 1]);
    expect(result.parts.map((p) => rowsOf(p, 'unknown'))).toEqual([0, 1, 0]);
    expect(result.parts.map((p) => rowsOf(p, 'missing'))).toEqual([null, null, 2]); // Book 3 and Book 5 — not the four found
    expect(result.parts[2]).toContain('Book 3');
    expect(result.parts[2]).toContain('Book 5');
  });

  it('names an item to the last part once, however many parts found it — and two entries under one barcode both', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const book = (title: string, values: Record<string, unknown>) => createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title, details: '{}', ...values });
    // one book under its EAN-13 and its ISBN-10, scanned by each in different parts; two entries sharing a barcode
    const both = await book('Scanned twice', { isbn13: '9780306406157', isbn10Upc: '0306406152' });
    const twinA = await book('Twin A', { isbn13: isbn(7) });
    const twinB = await book('Twin B', { isbn13: isbn(7) });
    await book('Never scanned', { isbn13: isbn(8) });
    const posted: Posted[] = [];
    const result = await stocktake.run({
      url: `/libraries/${shelf.id}/stocktake/report`,
      codes: ['9780306406157', '0306406152', isbn(7), isbn(91)],
      location: '',
      scanOwner: await scanQueueOwner(env.SESSION_SECRET, ravi),
      size: 1,
      fetch: toApp(ravi, posted),
    });
    expect(result.failed).toBeNull();
    expect(posted).toHaveLength(4);
    expect(posted[3]!.seen).toEqual([both.id, twinA.id, twinB.id]); // `both` once, though parts one and two each found it
    expect(rowsOf(result.parts[3]!, 'missing')).toBe(1);
    expect(result.parts[3]).toContain('Never scanned');
  });

  it('stops at a part the server refuses, with its sentence — a report is every part or none', async () => {
    const ravi = await member('ravi');
    const priya = await member('priya');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const posted: Posted[] = [];
    // the stamp is priya's, the session ravi's: refused at the first part, and the second is never sent
    const result = await stocktake.run({
      url: `/libraries/${shelf.id}/stocktake/report`,
      codes: [isbn(0), isbn(1), isbn(2)],
      location: '',
      scanOwner: await scanQueueOwner(env.SESSION_SECRET, priya),
      size: 2,
      fetch: toApp(ravi, posted),
    });
    expect(posted).toHaveLength(1);
    expect(result.parts).toEqual([]);
    expect(result.failed).toEqual({ at: 0, kind: 'refused', why: 'Those scans were held for whoever was signed in before. Reload the page.' });
  });

  it('reads a lapsed session as signed out and a failed fetch as no connection', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const base = { url: `/libraries/${shelf.id}/stocktake/report`, codes: [isbn(0), isbn(1), isbn(2)], location: '', scanOwner: await scanQueueOwner(env.SESSION_SECRET, ravi), size: 2 };
    let result = await stocktake.run({ ...base, fetch: toApp(ravi, [], { signedOutAt: 1 }) });
    expect(result.failed).toEqual({ at: 2, kind: 'signedOut', why: '' });
    result = await stocktake.run({ ...base, fetch: toApp(ravi, [], { offlineAt: 0 }) });
    expect(result.failed).toEqual({ at: 0, kind: 'offline', why: '' });
    // the real thing: no cookie at all, and the app answers the script's request with a 401 and a sentence, not the login page
    const nobody: Member = { ...ravi, cookie: '' };
    result = await stocktake.run({ ...base, fetch: toApp(nobody, []) });
    expect(result.failed).toEqual({ at: 0, kind: 'signedOut', why: '' });
  });
});
