// ARCH.md §16 #123: every free-text field a member or a file can fill has a length limit, counted in characters (code
// points). A form refuses a value over it — nothing cut, nothing written, what was typed shown back; an import leaves
// such a row out whole and counts it by the field's name; a provider's text is shortened at a sentence or a word; and
// what was stored before there were limits still renders, exports, moves, deletes and comes back from the trash.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addScannedItems,
  bulkAddTags,
  bulkMove,
  createItem,
  createItemWithTags,
  createLibrary,
  createShare,
  getItem,
  importItems,
  lendIfFree,
  saveView,
  tagsForItem,
  updateItem,
  updateItemWithTags,
  updateReview,
  updateSeries,
} from '../src/db/queries';
import type { Bindings } from '../src/env';
import app from '../src/index';
import {
  charCount,
  FieldTooLongError,
  firstChars,
  fitItemText,
  fitText,
  importRowProblem,
  ITEM_TEXT_LIMITS,
  type ItemTextField,
  cutUnits,
  itemTextProblem,
  longerThan,
  MAX_DETAILS_JSON,
  MAX_LOAN_NAME,
  MAX_SHARE_NAME,
  MAX_TAG,
  tooLongReason,
  tooLongSentence,
} from '../src/lib/limits';
import { cleanKindleBook, MAX_QUOTE_TEXT, quoteText } from '../src/lib/quotes';
import { MAX_SERIES_NAME, parseTitleSeries, seriesNameProblem } from '../src/lib/series';
import { newShareToken } from '../src/lib/share';
import { cleanDescription, fitCandidate, type Candidate } from '../src/metadata/provider';
import { watching, writes, type Ran } from './d1-watch';
import { activateFetchMock, assertNoPendingInterceptors, intercept, json } from './fetch-mock';
import { as, book, member, reviewsOf, rows, type Member } from './member-helpers';
import { scanQueueOwner } from '../src/lib/auth';

const EMOJI = '📚'; // one character, two UTF-16 units, four bytes of UTF-8
const text = (res: Response) => res.text();
const titles = async () => (await rows<{ title: string }>('SELECT title FROM items ORDER BY id')).map((r) => r.title);

let asha: Member;
let shelf: number;
beforeEach(async () => {
  asha = await member('asha', 'admin');
  shelf = (await createLibrary(env.DB, 'Main')).id;
});

/** The item form as a browser posts it: the fields a test names over the ones every form sends. */
const form = (fields: Record<string, string>) => ({ libraryId: String(shelf), mediaType: 'book', title: 'A title', status: 'not_started', copies: '1', ...fields });

describe('counting', () => {
  it('counts characters, not UTF-16 units: an emoji is one, and so is half of one left on its own', () => {
    expect(charCount('abc')).toBe(3);
    expect(charCount(EMOJI.repeat(4))).toBe(4);
    expect(EMOJI.repeat(4)).toHaveLength(8);
    expect(charCount(`a${EMOJI[0]}b`)).toBe(3); // a lone high surrogate
    expect(charCount('தமிழ்')).toBe(5);
    expect(longerThan(EMOJI.repeat(500), 500)).toBe(false);
    expect(longerThan(EMOJI.repeat(501), 500)).toBe(true);
    expect(longerThan('x'.repeat(500), 500)).toBe(false);
    expect(longerThan('x'.repeat(501), 500)).toBe(true);
    expect(longerThan('x'.repeat(2_000_000), 500)).toBe(true); // decided by its length alone: nothing is walked
    expect(longerThan(null, 5)).toBe(false);
  });

  it('names the field, its length and its limit', () => {
    const p = itemTextProblem({ title: 'x'.repeat(20_000) })!;
    expect(p).toEqual({ field: 'title', label: 'title', length: 20_000, max: 500 });
    expect(tooLongSentence(p)).toBe('Title too long: 20,000 characters, and the most it takes is 500. Shorten it and save again.');
    expect(tooLongReason(p)).toBe('a title longer than 500 characters');
    expect(tooLongReason({ label: 'original title', max: 500 })).toBe('an original title longer than 500 characters');
    expect(itemTextProblem({ title: 'fine', notes: null, description: undefined })).toBeNull();
    // only the fields a write sets are asked about
    expect(itemTextProblem({ copies: 2 } as never)).toBeNull();
  });

  it('firstChars ends between two characters, never through one', () => {
    expect(firstChars(`ab${EMOJI}cd`, 3)).toBe(`ab${EMOJI}`);
    expect(firstChars(EMOJI.repeat(10), 4)).toBe(EMOJI.repeat(4));
    expect(firstChars('abc', 10)).toBe('abc');
    // what goes to another household is cut in UTF-16 units, as its check counts — and no longer through a character
    expect(cutUnits(`a${EMOJI.repeat(10)}`, 4)).toBe(`a${EMOJI}`);
    expect(cutUnits(`a${EMOJI.repeat(10)}`, 5)).toBe(`a${EMOJI.repeat(2)}`);
    expect(cutUnits('abc', 5)).toBe('abc');
    expect(cutUnits(null, 5)).toBeNull();
    // the quotes' cut, which was `.slice(0, 5000)`: at an odd offset it left half an emoji
    const quote = quoteText(`a${EMOJI.repeat(MAX_QUOTE_TEXT)}`)!;
    expect(charCount(quote)).toBe(MAX_QUOTE_TEXT);
    expect(/\p{Surrogate}/u.test(quote)).toBe(false);
  });
});

describe('a provider’s text is shortened, never refused', () => {
  it('ends at the last sentence that fits, with an ellipsis; else at a word; and never splits a character', () => {
    const sentence = 'The quick brown fox jumps over the lazy dog. ';
    const long = sentence.repeat(400).trim(); // 18,000 characters
    const fitted = fitText(long, 10_000);
    expect(charCount(fitted)).toBeLessThanOrEqual(10_000);
    expect(fitted.endsWith('lazy dog. …')).toBe(true);
    expect(long.startsWith(fitted.slice(0, -2))).toBe(true);

    const words = 'word '.repeat(300).trim(); // no sentence ends
    const byWord = fitText(words, 500);
    expect(charCount(byWord)).toBeLessThanOrEqual(500);
    expect(byWord).toMatch(/word…$/);
    expect(byWord).not.toMatch(/wor…$|wo…$|w…$/);

    const emoji = fitText(EMOJI.repeat(600), 500);
    expect(charCount(emoji)).toBeLessThanOrEqual(500);
    expect(/\p{Surrogate}/u.test(emoji)).toBe(false);
    expect(emoji.endsWith('…')).toBe(true);

    expect(fitText('short', 500)).toBe('short');
    expect(fitText(EMOJI.repeat(500), 500)).toBe(EMOJI.repeat(500)); // at the limit: as it is
  });

  it('every candidate fits what an item takes, and a description cleaned from a provider does', () => {
    const c: Candidate = {
      mediaType: 'book',
      title: `${'A very long title '.repeat(40)}`,
      creators: Array.from({ length: 80 }, (_, i) => `Contributor Number ${i}`).join(', '),
      description: 'One sentence of it. '.repeat(900),
      details: {},
      provider: 'test',
    };
    const fitted = fitCandidate(c);
    expect(itemTextProblem(fitted)).toBeNull();
    expect(fitted.title.endsWith('…')).toBe(true);
    expect(fitted.creators).toMatch(/Contributor Number \d+…$/);
    expect(fitted.description!.endsWith('. …')).toBe(true);
    expect(fitCandidate({ ...c, title: 'Short', creators: 'One', description: 'Fine.' })).toMatchObject({ title: 'Short', creators: 'One', description: 'Fine.' });
    expect(charCount(cleanDescription(`<p>${'A sentence here. '.repeat(1000)}</p>`)!)).toBeLessThanOrEqual(ITEM_TEXT_LIMITS.description);
    expect(itemTextProblem(fitItemText({ title: 'x'.repeat(900), creators: null }))).toBeNull();
  });

  describe('through the routes', () => {
    beforeEach(() => activateFetchMock());
    afterEach(() => assertNoPendingInterceptors());

    const isbn = '9780000000019';
    const providers = (description: string) => {
      intercept('https://openlibrary.org', (p) => p.startsWith(`/search.json?q=isbn%3A${isbn}&`), json({ numFound: 1, docs: [{ key: '/works/OL1W', title: 'Long-winded', author_name: ['A. Writer'] }] }));
      intercept(
        'https://www.googleapis.com',
        (p) => p.startsWith(`/books/v1/volumes?q=isbn%3A${isbn}&`),
        json({ items: [{ volumeInfo: { title: 'Long-winded', description, industryIdentifiers: [{ type: 'ISBN_13', identifier: isbn }] } }] }),
      );
    };

    it('"Add all" adds a scan whose description is twice what one holds — shortened at a sentence', async () => {
      providers('A sentence of the blurb. '.repeat(900)); // 22,500 characters
      const res = await as(asha, '/api/scans/add', {
        json: { libraryId: shelf, codes: [{ code: isbn, at: '2026-12-02T10:00:00Z' }], scanOwner: await scanQueueOwner(env.SESSION_SECRET, { id: asha.id, sessionKey: asha.sessionKey }) },
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as { added: unknown[] }).added).toHaveLength(1);
      const [item] = await rows<{ description: string }>('SELECT description FROM items');
      expect(charCount(item!.description)).toBeLessThanOrEqual(10_000);
      expect(charCount(item!.description)).toBeGreaterThan(9_000);
      expect(item!.description.endsWith('blurb. …')).toBe(true);
    });

    it('a scan’s result carries the shortened description to the form, and the add it posts is taken', async () => {
      providers('A sentence of the blurb. '.repeat(900));
      const lookup = (await (await as(asha, `/api/lookup?barcode=${isbn}`)).json()) as { candidates: Candidate[] };
      const description = lookup.candidates[0]!.description!;
      expect(charCount(description)).toBeLessThanOrEqual(10_000);
      // as the result's own form posts it: a browser sends each line break as CR LF, which is one character here
      const res = await as(asha, '/items', { body: form({ title: 'Long-winded', description: description.replace(/\n/g, '\r\n'), source: 'openlibrary+googlebooks' }) });
      expect(res.status).toBe(302);
      expect((await rows<{ description: string }>('SELECT description FROM items'))[0]!.description).toBe(description);
    });

    it('the cover backfill fills a description from a provider’s long one, shortened, and goes on', async () => {
      const item = await book(asha, { libraryId: shelf, title: 'Long-winded', creators: 'A. Writer', isbn13: isbn, coverKey: 'has-a-cover' });
      intercept('https://openlibrary.org', (p) => p.startsWith('/search.json'), json({ docs: [{ title: 'Long-winded', author_name: ['A. Writer'] }] }));
      intercept(
        'https://www.googleapis.com',
        (p) => p.startsWith('/books/v1/volumes'),
        json({ items: [{ volumeInfo: { title: 'Long-winded', authors: ['A. Writer'], description: 'A sentence of the blurb. '.repeat(900) } }] }),
      );
      const res = await as(asha, '/api/backfill-covers', { json: { after: 0 } });
      expect(await res.json()).toMatchObject({ tried: 1, enriched: 1 });
      const description = (await getItem(env.DB, item.id))!.description!;
      expect(charCount(description)).toBeLessThanOrEqual(10_000);
      expect(description.endsWith('blurb. …')).toBe(true);
    });
  });
});

describe('the item form', () => {
  const FIELDS: Array<[ItemTextField, string]> = [
    ['title', 'title'],
    ['originalTitle', 'original title'],
    ['creators', 'creators'],
    ['publisher', 'publisher'],
    ['location', 'location'],
    ['published', 'published date'],
    ['isbn10Upc', 'ISBN-10 / UPC'],
    ['description', 'description'],
    ['notes', 'notes'],
    ['review', 'review'],
  ];

  it('takes each field at its limit and refuses it one over, with nothing written — made or edited', async () => {
    const existing = await book(asha, { libraryId: shelf, title: 'Already here' });
    for (const [field, label] of FIELDS) {
      const max = ITEM_TEXT_LIMITS[field];
      const over = await as(asha, '/items', { body: form({ [field]: 'x'.repeat(max + 1) }) });
      expect(over.status, field).toBe(400);
      const page = await text(over);
      expect(page, field).toContain(`${label.charAt(0).toUpperCase()}${label.slice(1)} too long: ${(max + 1).toLocaleString('en-US')} characters, and the most it takes is ${max.toLocaleString('en-US')}.`);
      expect(await titles(), field).toEqual(['Already here']);

      const edited = await as(asha, `/items/${existing.id}`, { body: form({ title: 'Already here', [field]: 'x'.repeat(max + 1) }) });
      expect(edited.status, field).toBe(400);
      expect((await getItem(env.DB, existing.id))!.updatedAt, field).toBe(existing.updatedAt);

      const at = await as(asha, '/items', { body: form({ [field]: 'x'.repeat(max) }) });
      expect(at.status, field).toBe(302);
      await env.DB.prepare('DELETE FROM items WHERE id <> ?1').bind(existing.id).run();
    }
  });

  it('counts an emoji as one character: five hundred of them are a title, and ten thousand a description', async () => {
    const res = await as(asha, '/items', { body: form({ title: EMOJI.repeat(500), description: EMOJI.repeat(10_000), notes: 'தமிழ்'.repeat(2_000) }) });
    expect(res.status).toBe(302);
    const [item] = await rows<{ title: string; description: string; notes: string }>('SELECT title, description, notes FROM items');
    expect(item).toEqual({ title: EMOJI.repeat(500), description: EMOJI.repeat(10_000), notes: 'தமிழ்'.repeat(2_000) });
    expect((await as(asha, '/items', { body: form({ title: EMOJI.repeat(501) }) })).status).toBe(400);
  });

  it('counts a line break as one character, as the field shows it, and stores it as one', async () => {
    const lines = Array.from({ length: 1000 }, () => '123456789').join('\r\n'); // 9,999 as typed; 10,998 with CR LF
    const res = await as(asha, '/items', { body: form({ notes: lines, description: 'a\r\nb', review: 'c\r\n\r\nd' }) });
    expect(res.status).toBe(302);
    const [item] = await rows<{ notes: string; description: string; review: string }>('SELECT notes, description, review FROM items');
    expect(item!.notes).toHaveLength(9_999);
    expect(item).toMatchObject({ description: 'a\nb', review: 'c\n\nd' });
  });

  it('shows the form again with the error tied to its field, what was typed kept, and a maxlength on every field', async () => {
    const res = await as(asha, '/items', { body: form({ title: 'T'.repeat(501), creators: 'Kept Author', notes: 'Kept notes', tags: 'kept, tags' }) });
    expect(res.status).toBe(400);
    const page = await text(res);
    expect(page).toMatch(/<p class="error" role="alert" id="item-form-error">Title too long: 501 characters, and the most it takes is 500\./);
    const title = /<input name="title"[^>]*>/.exec(page)![0];
    expect(title).toContain('aria-invalid="true"');
    expect(title).toContain('aria-describedby="item-form-error"');
    expect(title).toContain(`value="${'T'.repeat(501)}"`);
    expect(title).toContain('maxlength="500"');
    // nothing else is marked: the refusal is about the title alone
    expect(page.match(/aria-invalid="true"/g)).toHaveLength(1);
    expect(page).toContain('value="Kept Author"');
    expect(page).toContain('Kept notes');
    expect(page).toContain('value="kept, tags"');
    for (const [name, max] of [['creators', 500], ['originalTitle', 500], ['publisher', 500], ['location', 500], ['seriesName', 200]] as const) {
      expect(new RegExp(`<input name="${name}"[^>]*maxlength="${max}"`).test(page), name).toBe(true);
    }
    for (const name of ['description', 'review', 'notes']) expect(new RegExp(`<textarea name="${name}"[^>]*maxlength="10000"`).test(page), name).toBe(true);

    // a textarea's own error
    const notes = await text(await as(asha, '/items', { body: form({ notes: 'n'.repeat(10_001) }) }));
    expect(/<textarea name="notes"[^>]*>/.exec(notes)![0]).toContain('aria-describedby="item-form-error"');
    expect(notes).toContain('Notes too long: 10,001 characters, and the most it takes is 10,000.');
  });

  it('answers an htmx add — a scan’s or a search result’s — with the sentence, 400', async () => {
    const res = await as(asha, '/items', { body: form({ title: 'x'.repeat(501) }), htmx: true });
    expect(res.status).toBe(400);
    expect(await text(res)).toBe('Title too long: 501 characters, and the most it takes is 500. Shorten it and save again.');
    expect(await titles()).toEqual([]);
  });

  it('holds a tag to a hundred characters, a series’ name to two hundred, and the details box to its own limit', async () => {
    const tag = await as(asha, '/items', { body: form({ tags: `ok, ${'t'.repeat(MAX_TAG + 1)}` }) });
    expect(tag.status).toBe(400);
    const tagPage = await text(tag);
    expect(tagPage).toContain('Tag too long: 101 characters, and the most it takes is 100.');
    expect(/<input name="tags"[^>]*>/.exec(tagPage)![0]).toContain('aria-invalid="true"');

    const series = await as(asha, '/items', { body: form({ seriesName: 's'.repeat(MAX_SERIES_NAME + 1), seriesNumber: '1' }) });
    expect(series.status).toBe(400);
    const seriesPage = await text(series);
    expect(seriesPage).toContain('Series name too long: 201 characters, and the most it takes is 200.');
    expect(/<input name="seriesName"[^>]*>/.exec(seriesPage)![0]).toContain(`value="${'s'.repeat(201)}"`); // as typed, never cut

    const details = await as(asha, '/items', { body: form({ details: JSON.stringify({ k: 'd'.repeat(MAX_DETAILS_JSON) }) }) });
    expect(details.status).toBe(400);
    expect(await text(details)).toContain('Details JSON too long');
    expect(await titles()).toEqual([]);
    expect(await rows('SELECT name FROM tags')).toEqual([]);
    expect(await rows('SELECT name FROM series')).toEqual([]);

    const ok = await as(asha, '/items', { body: form({ tags: `${EMOJI.repeat(MAX_TAG)}`, seriesName: EMOJI.repeat(MAX_SERIES_NAME), seriesNumber: '2' }) });
    expect(ok.status).toBe(302);
    expect(await rows('SELECT name FROM tags')).toEqual([{ name: EMOJI.repeat(100) }]);
    expect(await rows('SELECT name FROM series')).toEqual([{ name: EMOJI.repeat(200) }]);
  });

  it('counts a tag as it is stored — lowercased — not as typed: a dotted capital I lowercases to two characters', async () => {
    const DOTTED = 'İ'; // one character typed; 'i' and a combining dot, two, once lowercased
    expect(charCount(DOTTED.toLowerCase())).toBe(2);
    const over = await as(asha, '/items', { body: form({ tags: DOTTED.repeat(60) }) });
    expect(over.status).toBe(400);
    expect(await text(over)).toContain('Tag too long: 120 characters, and the most it takes is 100.');
    expect(await rows('SELECT name FROM tags')).toEqual([]);
    await expect(createItemWithTags(env.DB, { libraryId: shelf, details: '{}', title: 'ok' }, [DOTTED.repeat(60)])).rejects.toBeInstanceOf(FieldTooLongError);
    expect(importRowProblem({ item: { title: 'ok' }, tags: [DOTTED.repeat(60)] }, 200)).toMatchObject({ field: 'tags', length: 120 });
    // fifty of them are a hundred stored: saved, and saved again untouched
    const ok = await as(asha, '/items', { body: form({ tags: DOTTED.repeat(50) }) });
    expect(ok.status).toBe(302);
    expect(await rows('SELECT name FROM tags')).toEqual([{ name: DOTTED.repeat(50).toLowerCase() }]);
  });

  it('never refuses the details a provider filled: the most Discogs makes is saved back from the edit form', async () => {
    // Discogs' caps (src/metadata/discogs.ts): 400 tracks, a title and an artist of 300 characters each
    const tracklist = Array.from({ length: 400 }, (_, i) => ({ position: `A${i + 1}`, title: 't'.repeat(300), duration: '12:34', artist: 'a'.repeat(300) }));
    const details = JSON.stringify({ discogs_id: 1234567, label: 'l'.repeat(300), tracklist });
    expect(details.length).toBeGreaterThan(250_000);
    const record = await createItem(env.DB, { libraryId: shelf, mediaType: 'vinyl', title: 'A box set', details });
    const res = await as(asha, `/items/${record.id}`, { body: form({ mediaType: 'vinyl', title: 'A box set, renamed', details }) });
    expect(res.status).toBe(302);
    expect(await getItem(env.DB, record.id)).toMatchObject({ title: 'A box set, renamed', details });
  });
});

describe('a review, from its own form on the item page', () => {
  it('takes ten thousand characters and refuses one more, the form open with what was typed', async () => {
    const ravi = await member('ravi');
    const item = await book(asha, { libraryId: shelf, rating: 8, review: 'As it was.' });
    await as(ravi, `/items/${item.id}`, { body: form({ title: item.title, rating: '6', review: 'Ravi’s.' }) }); // two people: the reviews are listed
    const mine = (await reviewsOf(item.id)).find((r) => r.userId === asha.id)!;
    const long = `${'r'.repeat(10_000)}!`;
    const res = await as(asha, `/items/${item.id}/reviews/${mine.id}`, { body: { rating: '9', review: long } });
    expect(res.status).toBe(400);
    const page = await text(res);
    expect(page).toMatch(/<p class="error" role="alert" id="review-error">Review too long: 10,001 characters, and the most it takes is 10,000\./);
    const area = new RegExp(`<form method="post" action="/items/${item.id}/reviews/${mine.id}"[^>]*>[\\s\\S]*?<textarea[^>]*>([^<]*)</textarea>`).exec(page)!;
    expect(area[0]).toContain('aria-describedby="review-error"');
    expect(area[1]!.trim()).toBe(long);
    expect((await reviewsOf(item.id)).find((r) => r.userId === asha.id)).toMatchObject({ rating: 8, review: 'As it was.' });

    expect((await as(asha, `/items/${item.id}/reviews/${mine.id}`, { body: { rating: '9', review: EMOJI.repeat(10_000) } })).status).toBe(302);
    expect((await reviewsOf(item.id)).find((r) => r.userId === asha.id)).toMatchObject({ rating: 9, review: EMOJI.repeat(10_000) });
  });
});

describe('what was stored before there were limits', () => {
  const LONG_TITLE = `Before limits ${'t'.repeat(1_500)}`;
  const LONG_NOTES = 'n'.repeat(12_000);

  async function old() {
    const item = await book(asha, { libraryId: shelf, title: 'Was short', notes: 'short', description: 'Kept description' });
    await env.DB.prepare('UPDATE items SET title = ?2, notes = ?3 WHERE id = ?1').bind(item.id, LONG_TITLE, LONG_NOTES).run();
    return item;
  }

  it('still renders: its page, its shelf, its edit form — holding the whole value', async () => {
    const item = await old();
    expect((await as(asha, `/items/${item.id}`)).status).toBe(200);
    expect(await text(await as(asha, `/libraries/${shelf}`))).toContain(LONG_TITLE);
    const edit = await as(asha, `/items/${item.id}/edit`);
    expect(edit.status).toBe(200);
    const page = await text(edit);
    expect(page).toContain(`value="${LONG_TITLE}"`);
    expect(page).toContain(LONG_NOTES);
  });

  it('the edit form refuses until the field is shortened, naming it and its length — then saves', async () => {
    const item = await old();
    const asItIs = { title: LONG_TITLE, notes: LONG_NOTES, description: 'Changed description' };
    const refused = await as(asha, `/items/${item.id}`, { body: form(asItIs) });
    expect(refused.status).toBe(400);
    const page = await text(refused);
    expect(page).toContain(`Title too long: ${LONG_TITLE.length.toLocaleString('en-US')} characters, and the most it takes is 500.`);
    expect(page).toContain(`value="${LONG_TITLE}"`); // nothing typed, or stored, is lost
    expect((await getItem(env.DB, item.id))!.description).toBe('Kept description');

    // the title shortened: now the notes are named
    const next = await as(asha, `/items/${item.id}`, { body: form({ ...asItIs, title: 'Shortened' }) });
    expect(next.status).toBe(400);
    expect(await text(next)).toContain('Notes too long: 12,000 characters, and the most it takes is 10,000.');
    expect((await getItem(env.DB, item.id))!.title).toBe(LONG_TITLE);

    const saved = await as(asha, `/items/${item.id}`, { body: form({ ...asItIs, title: 'Shortened', notes: 'n'.repeat(10_000) }) });
    expect(saved.status).toBe(302);
    expect(await getItem(env.DB, item.id)).toMatchObject({ title: 'Shortened', description: 'Changed description' });
  });

  it('is still exported whole, tagged, moved, re-covered, marked not owned and lent', async () => {
    const item = await old();
    const csv = await text(await as(asha, '/export.csv?after=0'));
    expect(csv).toContain(LONG_TITLE);
    expect(csv).toContain(LONG_NOTES);

    const other = (await createLibrary(env.DB, 'Other')).id;
    expect((await as(asha, '/bulk', { body: { action: 'tag-add', id: String(item.id), tag: 'old' } })).status).toBeLessThan(400);
    expect(await tagsForItem(env.DB, item.id)).toEqual(['old']);
    expect((await as(asha, '/bulk', { body: { action: 'move', id: String(item.id), libraryId: String(other) } })).status).toBeLessThan(400);
    expect((await getItem(env.DB, item.id))!.libraryId).toBe(other);
    // a write that sets other columns is asked only about those
    await updateItem(env.DB, item.id, { coverKey: 'a-cover', copies: 2 });
    expect((await as(asha, `/items/${item.id}/loan`, { body: { borrower: 'Ravi' } })).status).toBe(302);
    expect(await getItem(env.DB, item.id)).toMatchObject({ title: LONG_TITLE, notes: LONG_NOTES, coverKey: 'a-cover', copies: 2 });
  });

  it('is deleted into the trash and restored from it as it was', async () => {
    const item = await old();
    expect((await as(asha, `/items/${item.id}/delete`, { body: {} })).status).toBe(302);
    expect(await titles()).toEqual([]);
    const [row] = await rows<{ id: number; title: string }>('SELECT id, title FROM trash');
    expect(row!.title).toBe(LONG_TITLE);
    expect((await as(asha, '/trash')).status).toBe(200);
    expect((await as(asha, `/trash/${row!.id}/restore`, { body: {} })).status).toBe(302);
    const [back] = await rows<{ title: string; notes: string }>('SELECT title, notes FROM items');
    expect(back).toEqual({ title: LONG_TITLE, notes: LONG_NOTES });
    expect(await rows('SELECT id FROM trash')).toEqual([]);
  });
});

describe('the writing functions’ last guard', () => {
  it('throws rather than store a value over its limit, whoever calls', async () => {
    const item = await book(asha, { libraryId: shelf });
    const long = 'x'.repeat(501);
    const base = { libraryId: shelf, details: '{}' };
    await expect(createItem(env.DB, { ...base, title: long })).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(createItemWithTags(env.DB, { ...base, title: long }, [])).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(createItemWithTags(env.DB, { ...base, title: 'ok' }, ['t'.repeat(101)])).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(addScannedItems(env.DB, [{ item: { ...base, title: 'ok', description: 'd'.repeat(10_001) } }])).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(updateItem(env.DB, item.id, { publisher: long })).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(updateItemWithTags(env.DB, item.id, { title: long }, [])).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(updateItemWithTags(env.DB, item.id, { title: 'ok' }, [], undefined, asha.id, { rating: null, review: 'r'.repeat(10_001) })).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(importItems(env.DB, [{ item: { ...base, title: long }, tags: [] }])).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(bulkAddTags(env.DB, [item.id], ['t'.repeat(101)])).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(bulkMove(env.DB, [item.id], shelf, undefined, long)).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(updateReview(env.DB, item.id, 1, { rating: 1, review: 'r'.repeat(10_001) }, { id: asha.id, admin: true })).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(updateSeries(env.DB, 1, 's'.repeat(201), null)).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(createShare(env.DB, { token: newShareToken(), name: 'n'.repeat(MAX_SHARE_NAME + 1), libraryId: shelf })).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(saveView(env.DB, { libraryId: shelf, name: 'v'.repeat(61), params: '', createdBy: asha.id })).rejects.toBeInstanceOf(FieldTooLongError);
    await expect(lendIfFree(env.DB, { itemId: item.id, borrower: 'b'.repeat(MAX_LOAN_NAME + 1), contact: null, dueOn: null })).rejects.toBeInstanceOf(FieldTooLongError);
    expect(await titles()).toEqual(['The Dispossessed']);
    // a restore from the trash is the one caller that brings back what was stored
    expect(await importItems(env.DB, [{ item: { ...base, title: long }, tags: [] }], [], [], { stored: true })).toHaveLength(1);
  });
});

describe('the other forms', () => {
  it('bulk edit: a tag of a hundred characters, a location of five hundred — and neither one longer', async () => {
    const item = await book(asha, { libraryId: shelf });
    const bulk = (fields: Record<string, string>) => as(asha, '/bulk', { body: { id: String(item.id), ...fields } });
    expect((await bulk({ action: 'tag-add', tag: 't'.repeat(101) })).status).toBe(400);
    expect(await tagsForItem(env.DB, item.id)).toEqual([]);
    expect((await bulk({ action: 'tag-add', tag: EMOJI.repeat(100) })).status).toBeLessThan(400);
    expect(await tagsForItem(env.DB, item.id)).toEqual([EMOJI.repeat(100)]);
    expect((await bulk({ action: 'move', libraryId: String(shelf), location: 'l'.repeat(501) })).status).toBe(400);
    expect((await getItem(env.DB, item.id))!.location).toBeNull();
    expect((await bulk({ action: 'move', libraryId: String(shelf), location: EMOJI.repeat(500) })).status).toBeLessThan(400);
    expect((await getItem(env.DB, item.id))!.location).toBe(EMOJI.repeat(500));
  });

  it('a series’ name: two hundred characters, renamed; one more is refused as typed', async () => {
    await as(asha, '/items', { body: form({ seriesName: 'Earthsea', seriesNumber: '1' }) });
    const [series] = await rows<{ id: number }>('SELECT id FROM series');
    const res = await as(asha, `/series/${series!.id}`, { body: { name: 's'.repeat(201), total: '' } });
    expect(res.status).toBe(400);
    const page = await text(res);
    expect(page).toMatch(/<p class="error" role="alert" id="series-error">Series name too long: 201 characters, and the most it takes is 200\./);
    const input = /<input name="name"[^>]*>/.exec(page)![0];
    expect(input).toContain(`value="${'s'.repeat(201)}"`);
    expect(input).toContain('aria-describedby="series-error"');
    expect(input).toContain('maxlength="200"');
    expect(await rows('SELECT name FROM series')).toEqual([{ name: 'Earthsea' }]);
    expect((await as(asha, `/series/${series!.id}`, { body: { name: EMOJI.repeat(200), total: '' } })).status).toBe(302);
    expect(await rows('SELECT name FROM series')).toEqual([{ name: EMOJI.repeat(200) }]);
    expect(seriesNameProblem('s'.repeat(200))).toBeNull();
    // a title's suffix too long to be a series' name is no series: the title stays whole
    expect(parseTitleSeries(`A Book (${'s'.repeat(201)}, #1)`)).toBeNull();
    expect(parseTitleSeries('A Book (Earthsea, #1)')).toEqual({ title: 'A Book', series: { name: 'Earthsea', number: 1 } });
  });

  it('a share link’s name: five hundred characters; one more publishes nothing', async () => {
    const share = (name: string) => as(asha, '/shares', { body: { libraryId: String(shelf), name, sort: 'title' } });
    const refused = await share('n'.repeat(501));
    expect(refused.status).toBe(400);
    expect(await text(refused)).toBe('Link’s name too long: 501 characters, and the most it takes is 500. Shorten it and save again.');
    expect(await rows('SELECT id FROM shares')).toEqual([]);
    expect((await as(asha, '/shares', { body: { tag: 't'.repeat(101), name: 'By tag' } })).status).toBe(400);
    expect((await share(EMOJI.repeat(500))).status).toBe(302);
    expect(await rows('SELECT name FROM shares')).toEqual([{ name: EMOJI.repeat(500) }]);
    expect(await text(await as(asha, `/libraries/${shelf}`))).toMatch(/<input name="name" class="share-name"[^>]*maxlength="500"/);
  });

  it('a saved view’s name is refused over sixty characters, where it used to be cut — sixty emoji are a name', async () => {
    const save = (name: string) => as(asha, `/libraries/${shelf}/views`, { body: { name, params: 'sort=title' } });
    const refused = await save('v'.repeat(61));
    expect(refused.status).toBe(400);
    expect(await text(refused)).toContain('View’s name too long: 61 characters, and the most it takes is 60.');
    expect(await rows('SELECT name FROM saved_views')).toEqual([]);
    expect((await save(EMOJI.repeat(60))).status).toBe(302);
    expect(await rows('SELECT name FROM saved_views')).toEqual([{ name: EMOJI.repeat(60) }]);
  });

  it('a loan’s borrower and contact, a borrow’s lender, contact and note: refused over their lengths, never cut', async () => {
    const owned = await book(asha, { libraryId: shelf, copies: 1 });
    const lend = (fields: Record<string, string>) => as(asha, `/items/${owned.id}/loan`, { body: fields });
    const tooLong = await lend({ borrower: 'b'.repeat(201) });
    expect(tooLong.status).toBe(400);
    expect(await text(tooLong)).toContain('Borrower’s name too long: 201 characters, and the most it takes is 200.');
    expect((await lend({ borrower: 'Ravi', contact: 'c'.repeat(201) })).status).toBe(400);
    expect(await rows('SELECT id FROM loans')).toEqual([]);
    expect((await lend({ borrower: EMOJI.repeat(200), contact: 'c'.repeat(200) })).status).toBe(302);
    expect(await rows('SELECT borrower FROM loans')).toEqual([{ borrower: EMOJI.repeat(200) }]);

    const notOwned = await book(asha, { libraryId: shelf, title: 'Borrowed', copies: 0 });
    const borrow = (fields: Record<string, string>) => as(asha, `/items/${notOwned.id}/borrow`, { body: fields });
    expect((await borrow({ lender: 'l'.repeat(201) })).status).toBe(400);
    expect((await borrow({ lender: 'Meera', contact: 'c'.repeat(201) })).status).toBe(400);
    const note = await borrow({ lender: 'Meera', note: 'n'.repeat(501) });
    expect(note.status).toBe(400);
    expect(await text(note)).toContain('Note too long: 501 characters, and the most it takes is 500.');
    expect(await rows('SELECT id FROM borrows')).toEqual([]);
    expect((await borrow({ lender: EMOJI.repeat(200), contact: 'c'.repeat(200), note: EMOJI.repeat(500) })).status).toBe(302);
    expect(await rows('SELECT lender, note FROM borrows')).toEqual([{ lender: EMOJI.repeat(200), note: EMOJI.repeat(500) }]);
  });

  it('an API token’s name and a new member’s username: refused over their lengths', async () => {
    const token = await as(asha, '/account/tokens', { body: { name: 'k'.repeat(61) } });
    expect(await text(token)).toContain('A token’s name takes up to 60 characters.');
    expect(await rows('SELECT id FROM api_tokens')).toEqual([]);
    expect(await text(await as(asha, '/account/tokens', { body: { name: EMOJI.repeat(60) } }))).not.toContain('takes up to 60');
    expect(await rows('SELECT name FROM api_tokens')).toEqual([{ name: EMOJI.repeat(60) }]);

    const invited = await as(asha, '/settings/users', { body: { username: 'u'.repeat(65), role: 'member' } });
    expect(await text(invited)).toContain('A username takes up to 64 characters.');
    expect(await rows('SELECT username FROM users')).toEqual([{ username: 'asha' }]);
    await as(asha, '/settings/users', { body: { username: 'u'.repeat(64), role: 'member' } });
    expect(await rows('SELECT username FROM users ORDER BY id')).toEqual([{ username: 'asha' }, { username: 'u'.repeat(64) }]);
  });
});

describe('an import', () => {
  type Answer = { mapped?: number; inserted?: number; merged?: number; skipped: number; tooLong: Array<{ reason: string; rows: number }>; notesFull?: number; format: string };
  const run = async (list: Array<Record<string, string>>, dryRun = false, bindings: Bindings = env as Bindings) => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request('http://nalanda.test/api/import', {
        method: 'POST',
        headers: { origin: 'http://nalanda.test', cookie: asha.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ libraryId: shelf, rows: list, dryRun }),
      }),
      bindings,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    return (await res.json()) as Answer;
  };

  it('libib: a row with an over-long value is left out whole and counted by its field, in the preview and the result', async () => {
    const file: Array<Record<string, string>> = [
      { Title: 'Fine' },
      { Title: 'x'.repeat(501), Notes: 'never imported' },
      { Title: EMOJI.repeat(500), Description: EMOJI.repeat(10_000), Tags: `${EMOJI.repeat(100)}, short` }, // at every limit
      { Title: 'Long description', Description: 'd'.repeat(10_001) },
      { Title: 'Long notes', Notes: 'n'.repeat(10_001) },
      { Title: 'Long tag', Tags: `ok, ${'t'.repeat(101)}` },
      { Title: 'Long creators', Creators: 'c'.repeat(501) },
      { Title: 'Another long title'.repeat(40) },
      { Title: '' }, // no title: skipped as ever
    ];
    const expected = [
      { reason: 'a title longer than 500 characters', rows: 2 },
      { reason: 'a description longer than 10,000 characters', rows: 1 },
      { reason: 'notes longer than 10,000 characters', rows: 1 },
      { reason: 'a tag longer than 100 characters', rows: 1 },
      { reason: 'creators longer than 500 characters', rows: 1 },
    ];
    const preview = await run(file, true);
    expect(preview).toMatchObject({ format: 'libib', mapped: 2, skipped: 7, tooLong: expected });
    expect(await titles()).toEqual([]);

    const done = await run(file);
    expect(done).toMatchObject({ inserted: 2, skipped: 7, tooLong: expected });
    expect(await titles()).toEqual(['Fine', EMOJI.repeat(500)]);
    // nothing of a row left out arrived: not its tags, not a cut copy of it
    expect((await rows<{ name: string }>('SELECT name FROM tags ORDER BY name')).map((t) => t.name)).toEqual(['short', EMOJI.repeat(100)]);
    expect(await rows('SELECT id FROM items WHERE notes IS NOT NULL')).toEqual([]);
  });

  it('costs the same D1 calls with a row left out as without: one batch still', async () => {
    const count = async (list: Array<Record<string, string>>) => {
      const ran: Ran[] = [];
      let calls = 0;
      const d1 = watching(env.DB, (s) => ran.push(s));
      const counted = { ...d1, batch: (st: D1PreparedStatement[]) => (calls++, d1.batch(st)), prepare: (sql: string) => d1.prepare(sql) } as unknown as D1Database;
      await run(list, false, { ...env, DB: counted } as Bindings);
      return { batches: calls, singles: ran.filter((s) => s.via === 'statement').length, wroteItems: ran.filter((s) => writes(s.sql) && /insert into "items"/i.test(s.sql)).length };
    };
    const plain = await count([{ Title: 'One' }, { Title: 'Two' }]);
    const withLong = await count([{ Title: 'Three' }, { Title: 'x'.repeat(501) }, { Title: 'Four' }]);
    expect(withLong.batches).toBe(plain.batches);
    expect(withLong.singles).toBe(plain.singles);
    expect(withLong.wroteItems).toBe(2);
  });

  it('a Nalanda export: within the limits a row comes back as it was; over one — a series, a review, a borrower — it is left out', async () => {
    const whole = await book(asha, {
      libraryId: shelf,
      title: EMOJI.repeat(500),
      originalTitle: 'ஒ'.repeat(500),
      creators: 'c'.repeat(500),
      publisher: 'p'.repeat(500),
      location: 'l'.repeat(500),
      description: `${'d'.repeat(4_999)}\n${EMOJI.repeat(5_000)}`,
      notes: 'n'.repeat(10_000),
      review: 'r'.repeat(10_000),
      rating: 8,
    });
    const csv = await text(await as(asha, '/export.csv?after=0'));
    const parsed = parseCsv(csv);
    expect(parsed).toHaveLength(1);
    await env.DB.prepare('DELETE FROM items').run();
    expect(await run(parsed)).toMatchObject({ format: 'nalanda', inserted: 1, skipped: 0, tooLong: [] });
    const [back] = await rows<Record<string, string>>('SELECT title, original_title AS originalTitle, creators, publisher, location, description, notes, review FROM items');
    expect(back).toEqual({
      title: whole.title,
      originalTitle: whole.originalTitle,
      creators: whole.creators,
      publisher: whole.publisher,
      location: whole.location,
      description: whole.description,
      notes: whole.notes,
      review: whole.review,
    });

    await env.DB.prepare('DELETE FROM items').run();
    const row = parsed[0]!;
    const answer = await run([
      { ...row, title: 'Long series', series: 's'.repeat(201) },
      { ...row, title: 'Long review', reviews: JSON.stringify([{ by: 'asha', rating: 8, review: 'r'.repeat(10_001) }]) },
      { ...row, title: 'Long borrower', loans: `2026-01-01..@${'b'.repeat(201)}` },
      { ...row, title: 'Long original', original_title: 'o'.repeat(501) },
      { ...row, title: 'Long details', details: JSON.stringify({ k: 'v'.repeat(MAX_DETAILS_JSON) }) },
    ]);
    expect(answer.tooLong).toEqual([
      { reason: 'a series name longer than 200 characters', rows: 1 },
      { reason: 'a review longer than 10,000 characters', rows: 1 },
      { reason: 'a borrower’s name longer than 200 characters', rows: 1 },
      { reason: 'an original title longer than 500 characters', rows: 1 },
      { reason: `a details cell longer than ${MAX_DETAILS_JSON.toLocaleString('en-US')} characters`, rows: 1 },
    ]);
    expect(answer).toMatchObject({ inserted: 0, skipped: 5 });
    expect(await titles()).toEqual([]);
    expect(await rows('SELECT id FROM series')).toEqual([]);
    expect(await rows('SELECT id FROM loans')).toEqual([]);
  });

  it('Goodreads: an over-long review is left out, matched or new — and a matched book’s notes never grow past what notes hold', async () => {
    const here = await book(asha, { libraryId: shelf, title: 'Matched', creators: 'An Author', isbn13: '9780000000026', notes: 'h'.repeat(9_990) });
    const roomy = await book(asha, { libraryId: shelf, title: 'Roomy', creators: 'An Author', isbn13: '9780000000033', notes: 'kept' });
    const gr = (fields: Record<string, string>) => ({ 'Book Id': '1', Title: 'T', Author: 'An Author', 'Exclusive Shelf': 'read', 'My Rating': '4', Bookshelves: '', ...fields });
    const file = [
      gr({ Title: 'Matched', ISBN13: '="9780000000026"', 'Private Notes': 'more than the ten characters left', 'My Review': 'Merged review' }),
      gr({ Title: 'Roomy', ISBN13: '="9780000000033"', 'Private Notes': 'added', 'My Review': 'r'.repeat(10_001) }),
      gr({ Title: 'New and long', 'My Review': 'r'.repeat(10_001) }),
      gr({ Title: 'New and fine', 'My Review': EMOJI.repeat(10_000) }),
    ];
    const preview = await run(file, true);
    expect(preview).toMatchObject({ format: 'goodreads', mapped: 2, skipped: 2, notesFull: 1, tooLong: [{ reason: 'a review longer than 10,000 characters', rows: 2 }] });
    const done = await run(file);
    expect(done).toMatchObject({ merged: 1, inserted: 1, skipped: 2, notesFull: 1, tooLong: [{ reason: 'a review longer than 10,000 characters', rows: 2 }] });
    // the matched book took the row's review and reading; its notes are as they were, not cut and not grown
    expect(await getItem(env.DB, here.id)).toMatchObject({ notes: 'h'.repeat(9_990), review: 'Merged review', status: 'completed' });
    // the row left out merged nothing at all
    expect(await getItem(env.DB, roomy.id)).toMatchObject({ notes: 'kept', review: null });
    expect(await titles()).toEqual(['Matched', 'Roomy', 'New and fine']);
    // and a note that fits is still added after the household's own
    expect(await run([gr({ Title: 'Roomy', ISBN13: '="9780000000033"', 'Private Notes': 'added' })])).toMatchObject({ merged: 1, notesFull: 0 });
    expect((await getItem(env.DB, roomy.id))!.notes).toBe('kept\n\nadded');
  });

  it('StoryGraph and LibraryThing rows are held to the same limits', async () => {
    const sg = await run([
      { Title: 'x'.repeat(501), Authors: 'A', 'ISBN/UID': '', Format: 'paperback', 'Read Status': 'read', 'Dates Read': '', 'Star Rating': '4', Review: '', Tags: '' },
      { Title: 'Fine', Authors: 'A', 'ISBN/UID': '', Format: 'paperback', 'Read Status': 'read', 'Dates Read': '', 'Star Rating': '4', Review: 'r'.repeat(10_001), Tags: '' },
      { Title: 'Kept', Authors: 'A', 'ISBN/UID': '', Format: 'paperback', 'Read Status': 'read', 'Dates Read': '', 'Star Rating': '4', Review: 'Good.', Tags: '' },
    ]);
    expect(sg).toMatchObject({ format: 'storygraph', inserted: 1, skipped: 2 });
    expect(sg.tooLong).toEqual([
      { reason: 'a title longer than 500 characters', rows: 1 },
      { reason: 'a review longer than 10,000 characters', rows: 1 },
    ]);
    const lt = await run([
      { 'Book Id': '1', Title: 'Thing', 'Primary Author': 'B', Collections: 'Your library', Rating: '4', Review: '', 'Entry Date': '2024-01-01', Tags: '', Series: 's'.repeat(201) },
      { 'Book Id': '2', Title: 'Thing two', 'Primary Author': 'B', Collections: 'Your library', Rating: '4', Review: '', 'Entry Date': '2024-01-01', Tags: 't'.repeat(101) },
      { 'Book Id': '3', Title: 'Thing three', 'Primary Author': 'B', Collections: 'Your library', Rating: '4', Review: '', 'Entry Date': '2024-01-01', Tags: 'fine' },
    ]);
    expect(lt).toMatchObject({ format: 'librarything', inserted: 1, skipped: 2 });
    expect(lt.tooLong).toEqual([
      { reason: 'a series name longer than 200 characters', rows: 1 },
      { reason: 'a tag longer than 100 characters', rows: 1 },
    ]);
    expect(await titles()).toEqual(['Kept', 'Thing three']);
  });

  it('an item takes fifty tags from a file, as from the form: a row with more is left out and counted; a merge adds up to fifty and says so', async () => {
    const many = (n: number, prefix = 't') => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(', ');
    // counted as stored: "T0" and "t0" are one tag
    const libib = await run([{ Title: 'Fifty', Tags: many(50) }, { Title: 'Fifty-one', Tags: many(51) }, { Title: 'Fifty, twice over', Tags: `${many(50)}, T0, t1` }]);
    expect(libib).toMatchObject({ inserted: 2, skipped: 1, tooLong: [{ reason: 'more than 50 tags', rows: 1 }] });
    expect(await titles()).toEqual(['Fifty', 'Fifty, twice over']);
    expect(importRowProblem({ item: { title: 'ok' }, tags: many(51).split(', ') }, 200)).toMatchObject({ field: 'tags', length: 51, max: 50 });

    // a Goodreads row merged onto a book with 48 tags: the file's first two new ones, in its order, and no more
    const hereId = await createItemWithTags(env.DB, { libraryId: shelf, mediaType: 'book', title: 'Matched', creators: 'Some One', details: '{}' }, many(48, 'own').split(', '));
    const row = { Title: 'Matched', Author: 'Some One', 'Exclusive Shelf': 'read', Bookshelves: 'own0, a, b, c' };
    expect(await run([row], true)).toMatchObject({ merged: 1, tagsFull: 1 });
    expect(await run([row])).toMatchObject({ merged: 1, tagsFull: 1 });
    const tags = await tagsForItem(env.DB, hereId);
    expect(tags).toHaveLength(50);
    expect(tags.filter((t) => !t.startsWith('own'))).toEqual(['a', 'b']);
    // full now: the same file again adds nothing and says so
    expect(await run([row])).toMatchObject({ merged: 1, tagsFull: 1 });
    expect(await tagsForItem(env.DB, hereId)).toHaveLength(50);
  });

  it('an unrecognised column’s over-long value is left out and counted as #119 decided, the row kept', async () => {
    const answer = (await run([{ Title: 'With a column', 'Signed By': 's'.repeat(501) }, { Title: 'With a short one', 'Signed By': 'Asha' }])) as Answer & { unknown: { unfit: number; values: number } };
    expect(answer).toMatchObject({ inserted: 2, skipped: 0, tooLong: [] });
    expect(answer.unknown).toMatchObject({ unfit: 1, values: 1 });
  });

  it('checks a mapped row’s every text', () => {
    const item = { title: 'ok' };
    expect(importRowProblem({ item, tags: ['fine'] }, 200)).toBeNull();
    expect(importRowProblem({ item, borrows: [{ borrower: 'l'.repeat(201) }] }, 200)).toMatchObject({ label: 'lender’s name', max: 200 });
    expect(importRowProblem({ item, loans: [{ borrower: 'b', note: 'n'.repeat(501) }] }, 200)).toMatchObject({ label: 'loan’s note', max: 500 });
    expect(importRowProblem({ item: { ...item, beganOn: 'd'.repeat(101) } }, 200)).toMatchObject({ label: 'date', max: 100 });
  });

  it('Kindle: a book whose title or author is too long is left out and counted, never cut', async () => {
    const highlights = [{ text: 'A line worth keeping.', page: '12', note: null, at: null }];
    expect(cleanKindleBook({ title: 'x'.repeat(501), author: 'A', highlights })).toBeNull();
    expect(cleanKindleBook({ title: EMOJI.repeat(500), author: EMOJI.repeat(500), highlights })).toMatchObject({ title: EMOJI.repeat(500) });
    const res = await as(asha, '/api/import/kindle', {
      json: { libraryId: shelf, books: [{ title: 'x'.repeat(501), author: 'A', highlights }, { title: 'Kept', author: 'a'.repeat(501), highlights }, { title: 'Fine', author: 'A', highlights }] },
    });
    expect(await res.json()).toMatchObject({ created: 1, quotes: 1, skipped: 2, tooLong: 2 });
    expect(await titles()).toEqual(['Fine']);
  });
});

/** RFC 4180, as public/import.js parses it in the browser. */
function parseCsv(csv: string): Record<string, string>[] {
  const out: string[][] = [];
  let cell = '';
  let row: string[] = [];
  let quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const ch = csv[i]!;
    if (quoted) {
      if (ch === '"' && csv[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && csv[i + 1] === '\n') i++;
      row.push(cell);
      cell = '';
      if (row.length > 1 || row[0] !== '') out.push(row);
      row = [];
    } else cell += ch;
  }
  const [header, ...lines] = out;
  return lines.map((cells) => Object.fromEntries(header!.map((h, i) => [h, cells[i] ?? ''])));
}
