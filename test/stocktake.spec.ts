// Stocktake (ARCH.md §16 #112): a shelf checked against the barcodes scanned along it. The browser holds the walk and
// posts it; the server keeps nothing and answers from the items as they are, in one D1 batch. These hold the report —
// how a barcode meets a row whichever form either is in, each group, the scope, who may ask and what is refused — and
// that "Move here" is the bulk move, with its rules. The browser's loop is test/stocktake-browser.spec.ts.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  createItem,
  createLibrary,
  createUser,
  isbn10OfEan,
  STOCKTAKE_BY_EYE,
  STOCKTAKE_CODES,
  STOCKTAKE_MATCHES,
  STOCKTAKE_ROWS,
  STOCKTAKE_SCANS,
  STOCKTAKE_SEEN,
} from '../src/db/queries';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import app from '../src/index';
import { createSessionToken, scanQueueOwner, SESSION_COOKIE } from '../src/lib/auth';
import { stocktakeProbe } from '../src/routes/stocktake';
import swSource from '../public/sw.js?raw';
import { as, html, member, rows, type Member } from './member-helpers';

const ORIGIN = 'http://nalanda.test';
const EAN = '9780306406157';
const TEN = '0306406152'; // the same book's ISBN-10

type Body = { codes?: unknown; location?: unknown; scanOwner?: unknown; seen?: unknown; last?: unknown };

/** POST …/stocktake/report as `who` — the stamp theirs unless the body says otherwise, the last part unless it says otherwise. */
async function report(who: Member, shelf: number, body: Body, opts: { budget?: { left: number }; origin?: string; raw?: string } = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const bindings = (opts.budget ? { ...env, DB: budgeted(env.DB, opts.budget) } : env) as Bindings;
  const sent = { last: true, scanOwner: await scanQueueOwner(env.SESSION_SECRET, who), ...body };
  const res = await app.fetch(
    new Request(`${ORIGIN}/libraries/${shelf}/stocktake/report`, {
      method: 'POST',
      headers: { origin: opts.origin ?? ORIGIN, 'content-type': 'application/json', cookie: who.cookie },
      body: opts.raw ?? JSON.stringify(sent),
      redirect: 'manual',
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

/** One group of a report: its count as shown, and its rows' text, tags aside. */
function group(page: string, name: string): { count: string; rows: string[]; html: string } | null {
  const at = page.indexOf(`data-group="${name}"`);
  if (at < 0) return null;
  const end = page.indexOf('</section>', at);
  const part = page.slice(at, end);
  const text = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return {
    count: /data-count[^>]*>([^<]*)</.exec(part)?.[1]?.trim() ?? '',
    rows: [...part.matchAll(/<li [^>]*>([\s\S]*?)<\/li>/g)].map((m) => text(m[1]!)),
    html: part,
  };
}

const item = (libraryId: number, title: string, values: Record<string, unknown> = {}) =>
  createItem(env.DB, { libraryId, mediaType: 'book', title, details: '{}', ...values });

describe('a scanned code and the forms the catalog may hold it under', () => {
  it('pairs an EAN-13 with its ISBN-10, an ISBN-10 with its EAN-13, and a UPC-A with its leading zero', () => {
    expect(isbn10OfEan(EAN)).toBe(TEN);
    expect(stocktakeProbe(EAN)).toEqual({ code: EAN, keys: [EAN, TEN] });
    expect(stocktakeProbe('0-306-40615-2')).toEqual({ code: TEN, keys: [TEN, EAN] });
    expect(stocktakeProbe('080442957x')?.keys).toEqual(['080442957X', '9780804429573']); // typed with a small x
    expect(stocktakeProbe('9791234567896')?.keys).toEqual(['9791234567896']); // a 979 EAN has no ISBN-10
    expect(stocktakeProbe('075678164125')?.keys).toEqual(['075678164125', '0075678164125']);
    expect(stocktakeProbe('0075678164125')?.keys).toEqual(['0075678164125', '075678164125']);
    for (const no of ['', '1234567', '123456789012345', 'abc', '97803064061X7', '<b>12345678</b>']) expect(stocktakeProbe(no), no).toBeNull();
  });
});

describe('POST /libraries/:id/stocktake/report', () => {
  it('sorts a walk into here, missing, elsewhere, not catalogued and can’t be scanned — in one D1 batch', async () => {
    const ravi = await member('ravi'); // a member, not an admin: anyone may take stock
    const fiction = await createLibrary(env.DB, 'Fiction');
    const attic = await createLibrary(env.DB, 'Attic');
    const first = [
      await item(fiction.id, 'By its EAN', { isbn13: EAN }),
      await item(fiction.id, 'Held as an ISBN-10', { isbn10Upc: '0-441-47812-3' }), // typed with hyphens, no ISBN-13 at all
      await item(fiction.id, 'Typed as an ISBN-10', { isbn13: '9780804429573' }),
      await item(fiction.id, 'A record by its UPC', { mediaType: 'vinyl', isbn10Upc: '075678164125' }),
    ];
    const edition = await item(fiction.id, 'By another edition', { isbn13: '9780000000002' });
    await env.DB.prepare('INSERT INTO editions (item_id, isbn) VALUES (?1, ?2)').bind(edition.id, '9780060512750').run();
    const twin = await item(fiction.id, 'Two copies', { isbn13: '9780000000019', copies: 2 });
    const lent = await item(fiction.id, 'Missing, lent out', { isbn13: '9780000000026' });
    await env.DB.prepare(`INSERT INTO loans (item_id, borrower) VALUES (?1, 'Asha')`).bind(lent.id).run();
    await item(fiction.id, 'Missing, no reason', { isbn13: '9780000000033', location: 'Hall' });
    await item(fiction.id, 'Not owned, never missing', { isbn13: '9780000000040', copies: 0 });
    await item(fiction.id, 'Old Book, No Number');
    await item(fiction.id, 'A Game', { mediaType: 'boardgame' });
    await item(fiction.id, 'Not owned, no number', { copies: 0 });
    const stray = await item(attic.id, 'From the attic', { isbn13: '9780000000057', location: 'Trunk' });

    const codes = [EAN, '9780441478125', '080442957X', '0075678164125', '9780060512750', '9780000000019', '9780000000057', '9780000009999'];
    const budget = { left: 1000 };
    const res = await report(ravi, fiction.id, { codes }, { budget });
    expect(res.status).toBe(200);
    expect(1000 - budget.left).toBe(2); // the session, and the report's one batch
    const page = await res.text();

    const here = group(page, 'here')!;
    expect(here.count).toBe('6');
    expect(here.rows.map((r) => r.replace(/^\S+ /, ''))).toEqual([
      `By its EAN ${EAN}`,
      'Held as an ISBN-10 9780441478125',
      'Typed as an ISBN-10 080442957X',
      'A record by its UPC 0075678164125',
      'By another edition 9780060512750',
      'Two copies 9780000000019', // here after one scan, whatever its copies
    ]);
    expect(page).toContain(`data-seen="${[...first.map((i) => i.id), edition.id, twin.id].join(',')}"`);

    const missing = group(page, 'missing')!;
    expect(missing.count).toBe('2');
    expect(missing.rows.map((r) => r.replace(/^\S+ /, ''))).toEqual(['Missing, lent out Lent to Asha', 'Missing, no reason Hall']);

    const elsewhere = group(page, 'elsewhere')!;
    expect(elsewhere.count).toBe('1');
    expect(elsewhere.rows[0]).toContain('From the attic — Attic · Trunk');
    // "Move here" is the bulk move, aimed at this shelf, coming back to this page
    expect(elsewhere.html).toContain('action="/bulk"');
    expect(elsewhere.html).toContain(`<input type="hidden" name="id" value="${stray.id}"/>`);
    expect(elsewhere.html).toContain(`<input type="hidden" name="libraryId" value="${fiction.id}"/>`);
    expect(elsewhere.html).toContain(`<input type="hidden" name="back" value="/libraries/${fiction.id}/stocktake"/>`);
    expect(elsewhere.html).not.toContain('name="location"');

    const unknown = group(page, 'unknown')!;
    expect(unknown.count).toBe('1');
    expect(unknown.rows).toEqual(['9780000009999 Add by hand']);
    expect(unknown.html).toContain('data-stocktake-handoff'); // to the Add page's own queue: nothing is added here
    expect(unknown.html).toContain('href="/add?barcode=9780000009999"');

    const unscannable = group(page, 'unscannable')!;
    expect(unscannable.count).toBe('2');
    expect(unscannable.rows.map((r) => r.replace(/^\S+ /, ''))).toEqual(['A Game', 'Old Book, No Number']);
    expect(unscannable.html).toContain('aria-label="Seen: A Game"');

    // nothing was written, nothing was stored
    expect(await rows('SELECT id FROM items WHERE library_id = ?1', attic.id)).toEqual([{ id: stray.id }]);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('answers a 300-code walk in the same two D1 calls', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const isbn = (i: number) => `97800001${String(i).padStart(5, '0')}`;
    // 400 books on the shelf, in one statement; the walk scans the first 250, and 50 the catalog has never heard of
    await env.DB.prepare(
      `INSERT INTO items (library_id, media_type, title, isbn13, details)
       SELECT ?1, 'book', 'Book ' || printf('%04d', n), '97800001' || printf('%05d', n), '{}'
       FROM (WITH RECURSIVE c(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM c WHERE n < 399) SELECT n FROM c)`,
    )
      .bind(shelf.id)
      .run();
    const codes = [...Array.from({ length: 250 }, (_, i) => isbn(i)), ...Array.from({ length: 50 }, (_, i) => `97811111${String(i).padStart(5, '0')}`)];
    expect(codes).toHaveLength(300);
    const budget = { left: 1000 };
    const res = await report(ravi, shelf.id, { codes }, { budget });
    expect(res.status).toBe(200);
    expect(1000 - budget.left).toBe(2);
    const page = await res.text();
    expect(group(page, 'here')!.count).toBe('250');
    expect(group(page, 'missing')!.count).toBe('150');
    expect(group(page, 'missing')!.rows).toHaveLength(150);
    expect(group(page, 'unknown')!.count).toBe('50');
  });

  it('cuts a long Missing list, and a long list of what can’t be scanned, and says how many there are', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Everything');
    await env.DB.prepare(
      `INSERT INTO items (library_id, media_type, title, isbn13, details)
       SELECT ?1, 'book', 'Book ' || printf('%04d', n), '97800002' || printf('%05d', n), '{}'
       FROM (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?2) SELECT n FROM c)`,
    )
      .bind(shelf.id, STOCKTAKE_ROWS + 5)
      .run();
    // and 260 with nothing to scan
    await env.DB.prepare(
      `INSERT INTO items (library_id, media_type, title, details)
       SELECT ?1, 'boardgame', 'Game ' || printf('%04d', n), '{}'
       FROM (WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c WHERE n < ?2) SELECT n FROM c)`,
    )
      .bind(shelf.id, STOCKTAKE_BY_EYE + 10)
      .run();
    const page = await (await report(ravi, shelf.id, { codes: ['9780000200001'] })).text();
    const byEye = group(page, 'unscannable')!;
    expect(byEye.count).toBe('260');
    expect(byEye.rows).toHaveLength(STOCKTAKE_BY_EYE);
    expect(byEye.html).toContain('Showing the first 250 of 260.');
    const missing = group(page, 'missing')!;
    expect(missing.count).toBe('504');
    expect(missing.rows).toHaveLength(STOCKTAKE_ROWS);
    expect(missing.html).toContain('Showing the first 500 of 504.');
    expect(group(page, 'here')!.count).toBe('1');
  });

  it('narrows to one location: what is elsewhere on the same shelf is Elsewhere, and "Move here" puts it at the location', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const hall = await item(shelf.id, 'In the hall', { isbn13: '9780000000002', location: 'Hall' });
    await item(shelf.id, 'Hall, unscanned', { isbn13: '9780000000019', location: 'Hall' });
    const study = await item(shelf.id, 'From the study', { isbn13: '9780000000026', location: 'Study' });
    const nowhere = await item(shelf.id, 'No location', { isbn13: '9780000000033' });
    await item(shelf.id, 'Study, unscanned', { isbn13: '9780000000040', location: 'Study' });
    await item(shelf.id, 'Hall game', { mediaType: 'boardgame', location: 'Hall' });
    await item(shelf.id, 'Study game', { mediaType: 'boardgame', location: 'Study' });

    const page = await (await report(ravi, shelf.id, { codes: ['9780000000002', '9780000000026', '9780000000033'], location: 'Hall' })).text();
    expect(group(page, 'here')!.rows).toHaveLength(1);
    expect(page).toContain(`data-seen="${hall.id}"`);
    expect(group(page, 'missing')!.rows.map((r) => r.replace(/^\S+ /, ''))).toEqual(['Hall, unscanned']); // the study's unscanned book is not this walk's
    const elsewhere = group(page, 'elsewhere')!;
    expect(elsewhere.rows.map((r) => r.replace(/^\S+ /, '').replace(/ Move here$/, ''))).toEqual(['From the study — this shelf, at Study', 'No location — this shelf, no location']);
    expect(elsewhere.html).toContain('<input type="hidden" name="location" value="Hall"/>');
    expect(elsewhere.html).toContain(`name="back" value="/libraries/${shelf.id}/stocktake?location=Hall"/>`);
    expect(elsewhere.html).toContain('data-move-all'); // two of them: one button for both
    expect(group(page, 'unscannable')!.rows.map((r) => r.replace(/^\S+ /, ''))).toEqual(['Hall game']);

    // the form's own fields, posted as the browser would: the bulk move, with the location
    const moved = await as(ravi, '/bulk', {
      body: { action: 'move', libraryId: String(shelf.id), location: 'Hall', back: `/libraries/${shelf.id}/stocktake?location=Hall`, id: String(study.id) },
    });
    expect(moved.status).toBe(302);
    expect(moved.headers.get('location')).toBe(`/libraries/${shelf.id}/stocktake?location=Hall&bulk=move&n=1&to=${shelf.id}`);
    expect(await rows('SELECT id, location FROM items WHERE id IN (?1, ?2) ORDER BY id', study.id, nowhere.id)).toEqual([
      { id: study.id, location: 'Hall' },
      { id: nowhere.id, location: null },
    ]);
    // back on the page: the move's notice, and the script is told to show the report again
    const back = await html(ravi, moved.headers.get('location')!);
    expect(back).toContain('Moved 1 item');
    expect(back).toContain('data-auto="1"');
    expect(back).toContain(`data-scope="${shelf.id}|Hall"`);
  });

  it('moves a book from another shelf through the bulk move — any member’s, as a move on the shelf page is — and leaves its location alone', async () => {
    const ravi = await member('ravi');
    const fiction = await createLibrary(env.DB, 'Fiction');
    const attic = await createLibrary(env.DB, 'Attic');
    const stray = await item(attic.id, 'From the attic', { isbn13: '9780000000057', location: 'Trunk' });
    const res = await as(ravi, '/bulk', { body: { action: 'move', libraryId: String(fiction.id), back: `/libraries/${fiction.id}/stocktake`, id: String(stray.id) } });
    expect(res.headers.get('location')).toBe(`/libraries/${fiction.id}/stocktake?bulk=move&n=1&to=${fiction.id}`);
    expect(await rows('SELECT library_id AS shelf, location FROM items WHERE id = ?1', stray.id)).toEqual([{ shelf: fiction.id, location: 'Trunk' }]);
    // a location is a line of text: a move never takes a document for one
    const long = await as(ravi, '/bulk', { body: { action: 'move', libraryId: String(fiction.id), location: 'x'.repeat(501), back: `/libraries/${fiction.id}/stocktake`, id: String(stray.id) } });
    expect(long.status).toBe(400);
    expect(await rows('SELECT location FROM items WHERE id = ?1', stray.id)).toEqual([{ location: 'Trunk' }]);
    // a plain bulk move, with no location sent, is what it always was
    const again = await as(ravi, '/bulk', { body: { action: 'move', libraryId: String(fiction.id), back: `/libraries/${fiction.id}`, id: String(stray.id) } });
    expect(again.headers.get('location')).toBe(`/libraries/${fiction.id}?bulk=move&n=0&same=1&to=${fiction.id}`);
  });

  it('meets an identifier however it was typed or pasted: hyphens, dots, spaces, a tab, a non-breaking space, a small x', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    // everything classifyBarcode() sets aside when the number is scanned, the catalog's copy of it may hold
    await item(shelf.id, 'Hyphens', { isbn13: '978-0-306-40615-7' });
    await item(shelf.id, 'Dots', { isbn13: '978.0.441.01359.3' });
    await item(shelf.id, 'A tab after', { isbn13: '9780441172719\t' });
    await item(shelf.id, 'A non-breaking space', { isbn13: '9780000 000002' });
    await item(shelf.id, 'A line break', { isbn10Upc: '0 7464-35913\n2 6', mediaType: 'vinyl' });
    await item(shelf.id, 'A small x, hyphens', { isbn10Upc: '0-8044-2957-x' });
    await item(shelf.id, 'Not a number at all', { isbn13: 'n/a' });
    const page = await (
      await report(ravi, shelf.id, { codes: ['9780306406157', '9780441013593', '9780441172719', '9780000000002', '074643591326', '9780804429573'] })
    ).text();
    expect(group(page, 'here')!.rows.map((r) => r.replace(/^\S+ /, '').replace(/ \d+$/, '')).sort()).toEqual(
      ['A line break', 'A non-breaking space', 'A small x, hyphens', 'A tab after', 'Dots', 'Hyphens'].sort(),
    );
    expect(group(page, 'unknown')!.count).toBe('0');
    expect(group(page, 'missing')!.rows.map((r) => r.replace(/^\S+ /, ''))).toEqual(['Not a number at all']);
  });

  it('is told by the last part what earlier parts found, and calls none of it missing', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const a = await item(shelf.id, 'Found by part one', { isbn13: '9780000000002' });
    await item(shelf.id, 'Found by part two', { isbn13: '9780000000019' });
    await item(shelf.id, 'Never scanned', { isbn13: '9780000000026' });
    const first = await (await report(ravi, shelf.id, { codes: ['9780000000002'], last: false })).text();
    expect(first).toContain(`data-seen="${a.id}"`);
    expect(group(first, 'missing')).toBeNull(); // only the last part can say
    expect(group(first, 'unscannable')).toBeNull();
    const last = await (await report(ravi, shelf.id, { codes: ['9780000000019'], seen: [a.id], last: true })).text();
    expect(group(last, 'missing')!.rows.map((r) => r.replace(/^\S+ /, ''))).toEqual(['Never scanned']);
    // and a walk of nothing is the whole shelf, missing
    const none = await (await report(ravi, shelf.id, { codes: [] })).text();
    expect(group(none, 'missing')!.count).toBe('3');
  });

  it('is refused to a signed-out visitor, another origin, another account’s scans and a temporary password', async () => {
    const ravi = await member('ravi');
    const priya = await member('priya');
    const shelf = await createLibrary(env.DB, 'Fiction');
    await item(shelf.id, 'A Book', { isbn13: EAN });

    const out = await as(null, `/libraries/${shelf.id}/stocktake/report`, { json: { codes: [EAN] } });
    expect(out.status).toBe(302);
    expect(out.headers.get('location')).toBe('/login');
    expect((await as(null, `/libraries/${shelf.id}/stocktake`)).headers.get('location')).toBe('/login');
    expect((await as(null, `/libraries/${shelf.id}/stocktake/check?code=${EAN}`)).headers.get('location')).toBe('/login');

    const cross = await report(ravi, shelf.id, { codes: [EAN] }, { origin: 'https://evil.example' });
    expect(cross.status).toBe(403);
    expect(await cross.text()).toBe('Forbidden');

    // the stamp is priya's, the session ravi's — a walk left on a shared phone: nothing of the shelf is said
    const others = await report(ravi, shelf.id, { codes: [EAN], scanOwner: await scanQueueOwner(env.SESSION_SECRET, priya) });
    expect(others.status).toBe(409);
    expect(await others.text()).not.toContain('A Book');
    expect((await report(ravi, shelf.id, { codes: [EAN], scanOwner: undefined })).status).toBe(409);
    expect((await report(ravi, shelf.id, { codes: [EAN], scanOwner: '' })).status).toBe(409);

    const temp = await createUser(env.DB, { username: 'newcomer', passwordHash: 'pbkdf2$1$x$y', role: 'member', mustChangePassword: true });
    const cookie = `${SESSION_COOKIE}=${await createSessionToken(env.SESSION_SECRET, temp, Math.floor(Date.now() / 1000))}`;
    const newcomer: Member = { id: temp.id, name: 'newcomer', cookie, admin: false, sessionKey: temp.sessionKey };
    const held = await report(newcomer, shelf.id, { codes: [EAN] });
    expect(held.status).toBe(302);
    expect(held.headers.get('location')).toBe('/account');
    expect((await as(newcomer, `/libraries/${shelf.id}/stocktake`)).headers.get('location')).toBe('/account');
    expect((await as(newcomer, `/libraries/${shelf.id}/stocktake/check?code=${EAN}`)).headers.get('location')).toBe('/account');
  });

  it('takes at most 500 barcodes a request, and only barcodes', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const code = (i: number) => `97800003${String(i).padStart(5, '0')}`;
    expect(STOCKTAKE_CODES).toBe(500);
    expect((await report(ravi, shelf.id, { codes: Array.from({ length: STOCKTAKE_CODES }, (_, i) => code(i)) })).status).toBe(200);
    const over = await report(ravi, shelf.id, { codes: Array.from({ length: STOCKTAKE_CODES + 1 }, (_, i) => code(i)) });
    expect(over.status).toBe(400);
    expect(await over.text()).toBe('Send at most 500 barcodes per request.');
    for (const codes of [undefined, 'x', [12345678], ['<script>'], [{ code: 'nope' }], ['1234567']]) {
      expect((await report(ravi, shelf.id, { codes })).status, JSON.stringify(codes)).toBe(400);
    }
    expect((await report(ravi, shelf.id, { codes: [{ code: EAN, at: 'whenever' }] })).status).toBe(200); // as the device holds it
    expect((await report(ravi, shelf.id, { codes: [] }, { raw: '{not json' })).status).toBe(400);
    expect((await report(ravi, shelf.id, { codes: [] }, { raw: 'null' })).status).toBe(400);
    expect((await report(ravi, shelf.id, { codes: [], seen: 'x' })).status).toBe(400);
    expect((await report(ravi, shelf.id, { codes: [], seen: [1.5] })).status).toBe(400);
    // `seen` takes what the earlier parts of a full walk can name — each of them as many items as one answer lists —
    // so the browser's own list always fits, even when one barcode names several entries; past that it is hand-made
    expect(STOCKTAKE_SEEN).toBe((STOCKTAKE_SCANS / STOCKTAKE_CODES - 1) * STOCKTAKE_MATCHES);
    expect(STOCKTAKE_SEEN).toBeGreaterThan(STOCKTAKE_SCANS);
    expect((await report(ravi, shelf.id, { codes: [], seen: Array.from({ length: STOCKTAKE_SCANS + 1 }, (_, i) => i + 1) })).status).toBe(200);
    expect((await report(ravi, shelf.id, { codes: [], seen: Array.from({ length: STOCKTAKE_SEEN }, (_, i) => i + 1) })).status).toBe(200);
    const tooMany = await report(ravi, shelf.id, { codes: [], seen: Array.from({ length: STOCKTAKE_SEEN + 1 }, (_, i) => i + 1) });
    expect(tooMany.status).toBe(400);
    expect(await tooMany.text()).toBe(`seen takes at most ${STOCKTAKE_SEEN} item ids.`);
    expect((await report(ravi, shelf.id, { codes: [], location: 7 })).status).toBe(400);
    // half a surrogate pair, which JSON can spell: refused, not a 500 from the links the report would build of it
    expect((await report(ravi, shelf.id, { codes: [] }, { raw: `{"codes":[],"last":true,"scanOwner":${JSON.stringify(await scanQueueOwner(env.SESSION_SECRET, ravi))},"location":"Box \\ud83d"}` })).status).toBe(400);
    expect((await report(ravi, shelf.id + 99, { codes: [] })).status).toBe(404);
  });

  it('renders a title as text, whatever it holds', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    await item(shelf.id, '<img src=x onerror=alert(1)>', { isbn13: EAN, location: '"><script>alert(2)</script>' });
    const page = await (await report(ravi, shelf.id, { codes: [], location: '"><script>alert(2)</script>' })).text();
    expect(page).not.toContain('<img src=x');
    expect(page).not.toContain('<script>alert(2)');
    expect(page).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });
});

describe('GET /libraries/:id/stocktake/check', () => {
  it('names one barcode: here, elsewhere or unknown — in the same two calls', async () => {
    const ravi = await member('ravi');
    const fiction = await createLibrary(env.DB, 'Fiction');
    const attic = await createLibrary(env.DB, 'Attic');
    await item(fiction.id, 'The Dispossessed', { isbn13: EAN, location: 'Hall' });
    await item(attic.id, 'From the attic', { isbn13: '9780000000057' });
    const check = async (query: string) => (await as(ravi, `/libraries/${fiction.id}/stocktake/check?${query}`)).json();
    expect(await check(`code=${TEN}`)).toEqual({ where: 'here', title: 'The Dispossessed' });
    expect(await check(`code=${EAN}&location=Hall`)).toEqual({ where: 'here', title: 'The Dispossessed' });
    expect(await check(`code=${EAN}&location=Study`)).toEqual({ where: 'elsewhere', title: 'The Dispossessed' });
    expect(await check('code=9780000000057')).toEqual({ where: 'elsewhere', title: 'From the attic' });
    expect(await check('code=9780000009999')).toEqual({ where: 'unknown', title: null });
    expect((await as(ravi, `/libraries/${fiction.id}/stocktake/check?code=nope`)).status).toBe(400);
    expect((await as(ravi, `/libraries/${fiction.id + 99}/stocktake/check?code=${EAN}`)).status).toBe(404);

    const budget = { left: 1000 };
    const ctx = createExecutionContext();
    const res = await app.fetch(new Request(`${ORIGIN}/libraries/${fiction.id}/stocktake/check?code=${EAN}`, { headers: { cookie: ravi.cookie } }), { ...env, DB: budgeted(env.DB, budget) } as Bindings, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(1000 - budget.left).toBe(2);
  });
});

describe('GET /libraries/:id/stocktake', () => {
  it('is linked from the shelf, offers the locations in use there, and carries the scanner and its own script', async () => {
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const other = await createLibrary(env.DB, 'Attic');
    await item(shelf.id, 'One', { location: 'Hall' });
    await item(shelf.id, 'Two', { location: 'Hall' });
    await item(shelf.id, 'Three', { location: 'Study' });
    await item(other.id, 'Four', { location: 'Trunk' });
    expect(await html(ravi, `/libraries/${shelf.id}`)).toContain(`href="/libraries/${shelf.id}/stocktake"`);

    const res = await as(ravi, `/libraries/${shelf.id}/stocktake`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const page = await res.text();
    expect(page).toContain('<option value="Hall">Hall (2)</option>');
    expect(page).toContain('<option value="Study">Study (1)</option>');
    expect(page).not.toContain('Trunk');
    expect(page).toContain(`data-scope="${shelf.id}|"`);
    expect(page).toContain('data-stocktake="loading"');
    expect(page).not.toContain('data-auto');
    expect(page).toContain('id="stocktake-live" class="stocktake-live" aria-live="polite"');
    expect(page).toContain(`data-scan-owner="${await scanQueueOwner(env.SESSION_SECRET, ravi)}"`);
    // stocktake.js before scanner.js: the camera finds the page's own sink
    expect(page.indexOf('src="/stocktake.js"')).toBeGreaterThan(page.indexOf('src="/scan-queue.js"'));
    expect(page.indexOf('src="/scanner.js"')).toBeGreaterThan(page.indexOf('src="/stocktake.js"'));

    const hall = await html(ravi, `/libraries/${shelf.id}/stocktake?location=Hall`);
    expect(hall).toContain('<option value="Hall" selected="">Hall (2)</option>');
    expect(hall).toContain(`data-scope="${shelf.id}|Hall"`);
    expect(hall).toContain(`data-path="/libraries/${shelf.id}/stocktake?location=Hall"`);
    // a location this shelf doesn't use is the whole shelf
    const gone = await as(ravi, `/libraries/${shelf.id}/stocktake?location=Trunk`);
    expect(gone.status).toBe(302);
    expect(gone.headers.get('location')).toBe(`/libraries/${shelf.id}/stocktake`);
    expect((await as(ravi, `/libraries/${shelf.id + 99}/stocktake`)).status).toBe(404);
    expect((await as(ravi, '/libraries/x/stocktake')).status).toBe(404);
  });

  it('has its script among the files the service worker keeps, and nothing else of it', () => {
    expect(swSource).toContain("'/stocktake.js',");
    expect(swSource).not.toMatch(/stocktake\/(?:report|check)/);
  });
});
