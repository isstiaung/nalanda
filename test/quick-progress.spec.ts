// One-tap progress (ARCH.md §16 #126): the progress field on Now and the item page takes a page or a percentage, one
// parser on the server turns a percentage into a page through the book's page count — never guessing without one —
// and the installed app's long-press menu opens Reading now (its test is in test/pwa.spec.ts).
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { startRead } from '../src/db/queries';
import { MAX_PROGRESS_PAGE, parseProgressInput, PROGRESS_PATTERN } from '../src/lib/progress';
import { as, book, html, member, readsOf, rows } from './member-helpers';

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

describe('parseProgressInput', () => {
  it('reads a whole page, whatever the book’s length', () => {
    expect(parseProgressInput('212', 300)).toEqual({ ok: true, page: 212, percent: null });
    expect(parseProgressInput(' 212 ', null)).toEqual({ ok: true, page: 212, percent: null });
    expect(parseProgressInput('400', 300)).toEqual({ ok: true, page: 400, percent: null }); // a page count is often another edition's
    expect(parseProgressInput(String(MAX_PROGRESS_PAGE), null)).toMatchObject({ ok: true, page: MAX_PROGRESS_PAGE });
  });

  it('reads a percentage as a page of the book’s length: rounded to the nearest, a half up, never below page 1', () => {
    expect(parseProgressInput('47%', 300)).toEqual({ ok: true, page: 141, percent: 47 });
    expect(parseProgressInput('47 %', 300)).toEqual({ ok: true, page: 141, percent: 47 });
    expect(parseProgressInput('47.5%', 300)).toEqual({ ok: true, page: 143, percent: 47.5 }); // 142.5, up
    expect(parseProgressInput('47,5%', 300)).toEqual({ ok: true, page: 143, percent: 47.5 });
    expect(parseProgressInput('33.33%', 3)).toEqual({ ok: true, page: 1, percent: 33.33 });
    expect(parseProgressInput('0.1%', 300)).toEqual({ ok: true, page: 1, percent: 0.1 }); // 0.3 of a page: page 1
    expect(parseProgressInput('100%', 272)).toEqual({ ok: true, page: 272, percent: 100 }); // the last page, not a finish
  });

  it('refuses what isn’t one, what is out of range, and a percentage with no page count to take it of', () => {
    for (const raw of ['', 'lots', '12.5', '-3', '47%%', '%', '47 percent', '1e3', '12 34', '47.555%', 'p. 12', undefined, 42])
      expect(parseProgressInput(raw, 300), String(raw)).toEqual({ ok: false, why: 'invalid' });
    for (const raw of ['0', '100001', '0%', '0.00%', '100.01%', '101%', '250%'])
      expect(parseProgressInput(raw, 300), raw).toEqual({ ok: false, why: 'range' });
    expect(parseProgressInput('47%', null)).toEqual({ ok: false, why: 'no_length' });
    expect(parseProgressInput('47%', 0)).toEqual({ ok: false, why: 'no_length' });
  });

  it('the browser’s pattern lets through what the parser reads', () => {
    // as a browser compiles a pattern attribute: anchored, with the v flag
    const re = new RegExp(`^(?:${PROGRESS_PATTERN})$`, 'v');
    for (const ok of ['212', '47%', '47 %', '47.5%', '47,5%', '100%']) expect(re.test(ok), ok).toBe(true);
    for (const no of ['lots', '47%%', '12.5', '-3']) expect(re.test(no), no).toBe(false);
  });
});

describe('the progress field', () => {
  it('on Now: a percentage of a book with a page count is recorded as its page, and 100% is no finish', async () => {
    const asha = await member('asha', 'admin');
    const it = await book(asha, { title: 'Reading', length: 300 });
    await startRead(env.DB, it.id, daysAgo(10), asha.id);
    const page = await html(asha, '/now');
    expect(page).toContain('placeholder="Page or %"');
    expect(page).toContain('aria-label="Page reached, or percentage read, in Reading"');
    expect(page).toContain('inputmode="text"');
    const res = await as(asha, `/items/${it.id}/progress`, { body: { page: '47%', back: 'now' } });
    expect(res.headers.get('location')).toBe('/now');
    await as(asha, `/items/${it.id}/progress`, { body: { page: '100%', back: 'now' } });
    expect((await rows('SELECT page FROM reading_progress WHERE item_id = ?1 ORDER BY id', it.id)).map((r) => r['page'])).toEqual([141, 300]);
    expect(await readsOf(it.id)).toEqual([expect.objectContaining({ status: 'in_progress', endedOn: null })]);
    expect((await rows('SELECT status, progress_page FROM items WHERE id = ?1', it.id))[0]).toEqual({ status: 'in_progress', progress_page: 300 });
  });

  it('on Now: no page count, so a percentage is refused — it says so and links to the edit form — and a page still works', async () => {
    const asha = await member('asha', 'admin');
    const it = await book(asha, { title: 'Countless', length: null });
    await startRead(env.DB, it.id, daysAgo(10), asha.id);
    const now = await html(asha, '/now');
    expect(now).toContain('placeholder="Page"'); // no "%" offered where it can't be taken
    const refused = await as(asha, `/items/${it.id}/progress`, { body: { page: '47%', back: 'now' } });
    expect(refused.headers.get('location')).toBe(`/now?refused=${it.id}&why=nolength`);
    expect(await rows('SELECT id FROM reading_progress')).toEqual([]);
    expect(await html(asha, `/now?refused=${it.id}&why=nolength`)).toContain(
      `<p class="error" role="alert">Nothing was recorded for <a href="/items/${it.id}">Countless</a>: it has no page count, so a percentage can’t become a page — give the page, or <a href="/items/${it.id}/edit">add its page count</a>.</p>`,
    );
    await as(asha, `/items/${it.id}/progress`, { body: { page: '120', back: 'now' } });
    expect(await rows('SELECT page FROM reading_progress WHERE item_id = ?1', it.id)).toEqual([{ page: 120 }]);
  });

  it('on the item page: the same field and parser, the refusal in the swapped section with its link', async () => {
    const asha = await member('asha', 'admin');
    const it = await book(asha, { title: 'Countless', length: null });
    const counted = await book(asha, { title: 'Counted', length: 200 });
    expect(await html(asha, `/items/${counted.id}`)).toContain('A page, or how far as a percentage: 212 or 47%.');
    expect(await html(asha, `/items/${it.id}`)).toContain('A page. A percentage needs the book’s page count.');
    const swapped = await (await as(asha, `/items/${it.id}/progress`, { body: { page: '50%' }, htmx: true })).text();
    expect(swapped).toContain('role="alert"');
    expect(swapped).toContain('This book has no page count, so a percentage can’t become a page');
    expect(swapped).toContain(`<a href="/items/${it.id}/edit">Add its page count</a>`);
    // a percentage of a book never started starts it, as a page does (§16 #34), at that page
    const ok = await (await as(asha, `/items/${counted.id}/progress`, { body: { page: '25 %' }, htmx: true })).text();
    expect(ok).not.toContain('role="alert"');
    expect(await rows('SELECT page FROM reading_progress WHERE item_id = ?1', counted.id)).toEqual([{ page: 50 }]);
    const bad = await (await as(asha, `/items/${counted.id}/progress`, { body: { page: '120%' }, htmx: true })).text();
    expect(bad).toContain('Give a page from 1 to 100,000, or how far as a percentage, such as 47%.');
    expect(bad).not.toContain('Add its page count');
  });
});
