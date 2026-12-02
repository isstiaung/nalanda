// The Calibre import (ARCH.md §16 #124): a Calibre catalogue's books arrive as e-books — matched to the books already
// here and only ever added to, or added — with no path from anyone's disk kept, the Kindle ASIN in a private field, and
// a second import changing nothing. The fixture is HAND-MADE from what Calibre's catalogue is known to write: no real
// export was to hand (docs/decisions/124 lists the columns to check against one).
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary, createShare, listCustomFields, mergeCalibreItems, setItemTags } from '../src/db/queries';
import { FieldTooLongError } from '../src/lib/limits';
import {
  acceptCalibreRow,
  calibreFormats,
  calibreIdentifiers,
  calibreRatingOutOfTen,
  EXPORT_COLUMNS,
  looksLikeCalibre,
  looksLikeGoodreads,
  looksLikeLibraryThing,
  looksLikeNalandaExport,
  looksLikeStoryGraph,
  type MappedRow,
} from '../src/lib/csv';
import { budgeted, type Budget } from '../src/federation/budget';
import { newShareToken, toPublicItem } from '../src/lib/share';
import { toConnectionItem } from '../src/federation/items';
import { createConnectionView } from '../src/db/federation';
import { clearSharePageCache } from '../src/routes/share';
import type { Item } from '../src/db/schema';
import app from '../src/index';
import { calibreJsonRows, ratingMax } from '../public/calibre.js';
import catalog from './fixtures/calibre-catalog.csv?raw';
import { as, member, rows, type Member } from './member-helpers';

/** RFC 4180, as public/import.js reads a file: quoted cells, doubled quotes, commas and newlines inside quotes. */
function parseCsv(text: string): Array<Record<string, string>> {
  const table: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') table.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) table.push([...row, field]);
  const [headers, ...body] = table;
  return body.map((cells) => Object.fromEntries(headers!.map((h, i) => [h, cells[i] ?? ''])));
}

const FILE = parseCsv(catalog);
const HEADERS = Object.keys(FILE[0]!);
const OWNED = { owned: true, ratingOutOfTen: true };
const accepted = (row: Record<string, string>, opts = OWNED): MappedRow => {
  const out = acceptCalibreRow(row, opts);
  if (!('row' in out)) throw new Error(`left out: ${'left' in out ? out.left : out.tooLong.label}`);
  return out.row;
};
const byTitle = (title: string) => FILE.find((r) => r['title'] === title)!;

/** A row with only the columns named, in a file that is still Calibre's. */
const calibre = (values: Record<string, string>): Record<string, string> => ({ ...Object.fromEntries(HEADERS.map((h) => [h, ''])), ...values });

describe('recognising a Calibre catalogue', () => {
  it('by its columns, whatever their case and order — and never as one of the others, nor they as it', () => {
    expect(looksLikeCalibre(HEADERS)).toBe(true);
    expect(looksLikeCalibre([...HEADERS].reverse().map((h) => h.toUpperCase()))).toBe(true);
    expect(looksLikeCalibre(['Title', 'Authors', 'Series Index', 'Identifiers'])).toBe(true);
    for (const other of [looksLikeNalandaExport, looksLikeGoodreads, looksLikeStoryGraph, looksLikeLibraryThing]) expect(other(HEADERS)).toBe(false);
    expect(looksLikeCalibre([...EXPORT_COLUMNS])).toBe(false); // our own export has `series` and `formats`, and none of Calibre's marks
    expect(looksLikeCalibre(['Title', 'Creators', 'EAN_ISBN13', 'Publisher'])).toBe(false); // libib
    expect(looksLikeCalibre(['Title', 'Author', 'ISBN', 'Exclusive Shelf', 'Date Added'])).toBe(false); // Goodreads
    expect(looksLikeCalibre(['title', 'authors', 'uuid'])).toBe(false); // one mark is not enough
    // a custom column named as one of Calibre's own is no mark
    expect(looksLikeCalibre(['title', '#uuid', '#pubdate', '#identifiers'])).toBe(false);
  });
});

describe('a Calibre row', () => {
  it('maps a book: authors, ISBN, publisher, the day published and added, language, series, tags, rating, the description without its HTML', () => {
    const m = accepted(byTitle('The Dispossessed'));
    expect(m.item).toMatchObject({
      mediaType: 'book',
      title: 'The Dispossessed',
      creators: 'Ursula K. Le Guin',
      isbn13: '9780061054884',
      isbn10Upc: null,
      publisher: 'Harper Voyager',
      published: '1974-05-01',
      language: 'en',
      formats: 'ebook',
      copies: 1,
      status: 'not_started',
      rating: 10,
      addedAt: '2023-02-11 00:00:00',
      details: '{}',
    });
    expect(m.item.description).toBe(
      'Shevek, a brilliant physicist, decides to take action. He will seek answers, question the unquestionable, and attempt to tear down the walls of hatred.\n\nA Hugo & Nebula winner.',
    );
    expect(m.series).toEqual({ name: 'Hainish Cycle', number: 6 });
    expect(m.tags).toEqual(['Science Fiction', 'Classics']);
    expect(m.reads).toBeUndefined(); // Calibre keeps no reading
    // the Kindle ASIN and the custom columns are unknown columns: private custom fields, never details (§16 #119)
    expect(m.unknown).toEqual([
      { name: 'ASIN', value: 'B000FC11GA' },
      { name: 'genre', value: 'Utopian fiction' },
      { name: 'read', value: 'True' },
    ]);
  });

  it('never keeps a path: formats are read for the kind of file, the cover not at all', () => {
    for (const row of FILE.filter((r) => r['title'])) {
      const kept = JSON.stringify(accepted(row));
      expect(kept).not.toMatch(/Calibre Library|\/Users\/|C:\\\\|cover\.jpg|\.epub|\.azw3|\.m4b/);
      // nor what only that Calibre means: its ids, the size, the library's name
      expect(kept).not.toMatch(/0b8ad0a5|1c9be1b6|2dacf2c7|3ebd03d8|1048576/);
    }
    expect(calibreFormats('/Users/a, b/Calibre Library/X/Y (1)/Y - X.epub')).toBe('ebook'); // a comma inside a path
    expect(calibreFormats('EPUB, AZW3, KFX, PDF')).toBe('ebook');
    expect(calibreFormats('')).toBe('ebook'); // it is in a Calibre library
    expect(calibreFormats('mp3')).toBe('audiobook');
    expect(calibreFormats('C:\\Books\\Piranesi.m4b')).toBe('audiobook');
    expect(calibreFormats('epub, m4b')).toBe('ebook,audiobook');
    expect(calibreFormats("['/x/y.epub', '/x/y.mobi']")).toBe('ebook'); // a list as Python prints one
    expect(accepted(byTitle('Piranesi')).item.formats).toBe('audiobook');
  });

  it('reads the authors: " & " between people, "Last, First" turned round, author_sort when there is nothing else', () => {
    expect(accepted(byTitle('Good Omens')).item.creators).toBe('Terry Pratchett, Neil Gaiman');
    expect(accepted(calibre({ title: 'A', authors: 'Le Guin, Ursula K. & Pratchett, Terry' })).item.creators).toBe('Ursula K. Le Guin, Terry Pratchett');
    expect(accepted(calibre({ title: 'A', author_sort: 'Clarke, Susanna' })).item.creators).toBe('Susanna Clarke');
    expect(accepted(calibre({ title: 'A', authors: 'Martin Luther King, Jr.' })).item.creators).toBe('Martin Luther King, Jr.');
    expect(accepted(calibre({ title: 'A', authors: 'Le Guin| Ursula K.' })).item.creators).toBe('Ursula K. Le Guin'); // Calibre's own stand-in for a comma
    expect(accepted(byTitle('மாதொருபாகன்')).item).toMatchObject({ creators: 'பெருமாள் முருகன்', language: 'ta', publisher: 'காலச்சுவடு', formats: 'ebook' });
  });

  it('reads the identifiers: an ISBN, an ASIN that is never a barcode, and nothing else', () => {
    expect(calibreIdentifiers('isbn:9780061054884,amazon:B000FC11GA,goodreads:13651')).toEqual({ isbn13: '9780061054884', isbn10: null, asin: 'B000FC11GA' });
    expect(calibreIdentifiers("{'isbn': '978-0-06-105488-4', 'mobi-asin': 'b000fc11ga'}")).toEqual({ isbn13: '9780061054884', isbn10: null, asin: 'B000FC11GA' });
    expect(calibreIdentifiers('amazon_uk:B0054LJH8S, url:https://example.com/a:b')).toEqual({ isbn13: null, isbn10: null, asin: 'B0054LJH8S' });
    // Amazon's id for a printed book is its ISBN-10: an ISBN, not an ASIN
    expect(calibreIdentifiers('amazon:006105488X')).toEqual({ isbn13: null, isbn10: '006105488X', asin: null });
    expect(calibreIdentifiers('isbn:not-one, google:abcDEF')).toEqual({ isbn13: null, isbn10: null, asin: null });
    const omens = accepted(byTitle('Good Omens'));
    expect(omens.item).toMatchObject({ isbn13: null, isbn10Upc: null });
    expect(omens.unknown).toEqual([{ name: 'ASIN', value: 'B0054LJH8S' }]);
    expect(accepted(byTitle('Piranesi')).item).toMatchObject({ isbn13: null, isbn10Upc: '1635575634' });
    // the isbn column wins over the identifiers
    expect(accepted(calibre({ title: 'A', isbn: '978-1-63557-563-7', identifiers: 'isbn:9780061054884' })).item.isbn13).toBe('9781635575637');
  });

  it('reads ratings out of ten when the file has one past five, and as stars otherwise', () => {
    expect(calibreRatingOutOfTen(8)).toBe(true);
    expect(calibreRatingOutOfTen(5)).toBe(false);
    expect(calibreRatingOutOfTen(null)).toBe(false);
    expect(ratingMax(FILE)).toBe(10);
    expect(ratingMax([{ Rating: '4' }, { Rating: '' }, { Rating: '4.5' }])).toBe(4.5);
    expect(ratingMax([{ title: 'no such column' }])).toBeNull();
    const rated = (rating: string, ratingOutOfTen: boolean) => accepted(calibre({ title: 'A', rating }), { owned: true, ratingOutOfTen }).item.rating;
    expect([rated('8', true), rated('10', true), rated('1', true), rated('12', true)]).toEqual([8, 10, 1, 10]);
    expect([rated('4', false), rated('4.5', false), rated('5', false), rated('0.5', false)]).toEqual([8, 9, 10, 1]);
    expect([rated('0', true), rated('', false), rated('great', true)]).toEqual([null, null, null]);
  });

  it('leaves a row with no title out, with the reason; an undefined date is none; a series index without a series is nothing', () => {
    expect(acceptCalibreRow(FILE.at(-1)!, OWNED)).toEqual({ left: 'no_title' });
    const omens = accepted(byTitle('Good Omens'));
    expect(omens.item.published).toBeNull(); // Calibre's "undefined" date, the year 101
    expect(omens.series).toBeNull(); // series_index is 1.0 on every book
    expect(omens.item.description).toBeNull();
    expect(accepted(byTitle('Good Omens'), { owned: false, ratingOutOfTen: true }).item.copies).toBe(0);
    // a language Calibre names that we have no code for is left to the household's default
    expect('language' in accepted(calibre({ title: 'A', languages: 'tlh' })).item).toBe(false);
    expect(accepted(calibre({ title: 'A', languages: 'fra, eng' })).item.language).toBe('fr');
  });

  it('a custom column is never read as one of Calibre’s own, and nothing private or unknown reaches details', () => {
    const m = accepted({ ...calibre({ title: 'A', authors: 'B' }), '#isbn': '9780061054884', '#notes': 'SENTINEL-NOTE', Location: 'Kindle', Shelfmark: 'SENTINEL-MARK', details: '{"x":1}' });
    expect(m.item).toMatchObject({ isbn13: null, details: '{}', location: 'Kindle', notes: null });
    expect(m.unknown).toEqual([
      { name: 'isbn', value: '9780061054884' },
      { name: 'notes', value: 'SENTINEL-NOTE' },
      { name: 'Shelfmark', value: 'SENTINEL-MARK' },
    ]);
    expect(m.reserved).toEqual(['details']);
    const item = { ...m.item, id: 1, libraryId: 1 } as unknown as Item;
    expect(JSON.stringify(toPublicItem(item))).not.toMatch(/SENTINEL|Kindle/);
    expect(JSON.stringify(toConnectionItem(item))).not.toMatch(/SENTINEL|Kindle/);
  });
});

describe('a Calibre row over a field’s limit (§16 #123)', () => {
  const problem = (values: Record<string, string>) => {
    const out = acceptCalibreRow(calibre({ title: 'A', authors: 'B', ...values }), OWNED);
    return 'tooLong' in out ? { field: out.tooLong.field, max: out.tooLong.max } : 'row' in out ? 'accepted' : out.left;
  };

  it('is left out whole, the field named — a title, the authors or the publisher past 500 characters, notes past 10,000 — never cut', () => {
    expect(problem({ title: 'x'.repeat(500) })).toBe('accepted');
    expect(problem({ title: '📚'.repeat(500) })).toBe('accepted'); // characters, not UTF-16 units
    expect(problem({ title: 'x'.repeat(501) })).toEqual({ field: 'title', max: 500 });
    expect(problem({ authors: 'y'.repeat(501) })).toEqual({ field: 'creators', max: 500 });
    expect(problem({ publisher: 'p'.repeat(501) })).toEqual({ field: 'publisher', max: 500 });
    expect(problem({ notes: 'n'.repeat(10_000) })).toBe('accepted');
    expect(problem({ notes: 'n'.repeat(10_001) })).toEqual({ field: 'notes', max: 10_000 });
    expect(problem({ series: 's'.repeat(201) })).toEqual({ field: 'series', max: 200 });
    expect(problem({ tags: `fine, ${'t'.repeat(101)}` })).toEqual({ field: 'tags', max: 100 });
  });

  it('the description is the member’s file, not a provider’s: measured as it would be stored, kept whole, and its row left out past 10,000', () => {
    // markup around exactly 10,000 characters of text: the cell is longer, what is stored is not — and it is kept whole
    const whole = accepted(calibre({ title: 'A', comments: `<div><p>${'d'.repeat(10_000)}</p></div>` }));
    expect(whole.item.description).toBe('d'.repeat(10_000));
    // one more and the row is left out — never ended at a sentence with an ellipsis, as a provider's blurb would be
    expect(problem({ comments: `<div><p>${'Sentence. '.repeat(1_000)}d</p></div>` })).toEqual({ field: 'description', max: 10_000 });
  });

  it('and the writer refuses one a caller didn’t check', async () => {
    const shelf = await createLibrary(env.DB, 'E-books');
    const row = accepted(calibre({ title: 'A', authors: 'B' }));
    // as the route hands it on (no reads or reviews of its own: Calibre keeps none)
    const long = { ...row, item: { ...row.item, libraryId: shelf.id, title: 'x'.repeat(501) } } as unknown as Parameters<typeof mergeCalibreItems>[1][number];
    await expect(mergeCalibreItems(env.DB, [long])).rejects.toBeInstanceOf(FieldTooLongError);
    expect(await rows('SELECT id FROM items')).toEqual([]);
  });
});

describe('calibredb’s JSON (public/calibre.js)', () => {
  const JSON_FILE = JSON.stringify([
    {
      id: 12,
      title: 'The Dispossessed',
      authors: 'Ursula K. Le Guin',
      formats: ['/Users/reader/Calibre Library/Ursula K. Le Guin/The Dispossessed (12)/The Dispossessed - Ursula K. Le Guin.epub'],
      identifiers: { isbn: '9780061054884', amazon: 'B000FC11GA' },
      languages: ['eng'],
      tags: ['Science Fiction', 'Classics'],
      rating: 10,
      series: 'Hainish Cycle',
      series_index: 6.0,
      pubdate: '1974-05-01T00:00:00+00:00',
      timestamp: '2023-02-11T09:30:12+00:00',
      uuid: '0b8ad0a5-5a5e-4c1a-9a27-1f2a3b4c5d6e',
      '*genre': 'Utopian fiction',
      cover: '/Users/reader/Calibre Library/Ursula K. Le Guin/The Dispossessed (12)/cover.jpg',
    },
    { id: 13, title: 'Good Omens', authors: 'Terry Pratchett & Neil Gaiman', formats: [], identifiers: {}, rating: null },
  ]);

  it('becomes the rows a catalogue CSV would have given, and maps the same', () => {
    const list = calibreJsonRows(JSON_FILE)!;
    expect(list).toHaveLength(2);
    expect(Object.keys(list[1]!)).toEqual(Object.keys(list[0]!)); // every row has every column
    expect(looksLikeCalibre(Object.keys(list[0]!))).toBe(true);
    expect(list[0]).toMatchObject({ identifiers: 'isbn:9780061054884,amazon:B000FC11GA', tags: 'Science Fiction, Classics', rating: '10', series_index: '6', '#genre': 'Utopian fiction' });
    const m = accepted(list[0]!);
    expect(m.item).toMatchObject({ title: 'The Dispossessed', isbn13: '9780061054884', formats: 'ebook', language: 'en', rating: 10, published: '1974-05-01' });
    expect(m.series).toEqual({ name: 'Hainish Cycle', number: 6 });
    expect(m.unknown).toEqual([{ name: 'ASIN', value: 'B000FC11GA' }, { name: 'genre', value: 'Utopian fiction' }]);
    expect(JSON.stringify(m)).not.toMatch(/Calibre Library|cover\.jpg/);
    expect(accepted(list[1]!).item).toMatchObject({ title: 'Good Omens', creators: 'Terry Pratchett, Neil Gaiman', rating: null });
  });

  // UNVERIFIED against a real export: whether calibredb ever writes `authors` as a list. If it does, a list is people,
  // and Calibre's own separator between people is " & " — joined with ", " the two would read as one "Last, First".
  it('reads authors given as a list as the people Calibre would have joined with " & "', () => {
    const [row] = calibreJsonRows(JSON.stringify([{ title: 'Good Omens', authors: ['Terry Pratchett', 'Neil Gaiman'], author_sort: ['Pratchett, Terry', 'Gaiman, Neil'], tags: ['Fantasy', 'Humour'] }]))!;
    expect(row).toMatchObject({ authors: 'Terry Pratchett & Neil Gaiman', author_sort: 'Pratchett, Terry & Gaiman, Neil', tags: 'Fantasy, Humour' });
    expect(accepted(row!).item.creators).toBe('Terry Pratchett, Neil Gaiman');
    const [sorted] = calibreJsonRows(JSON.stringify([{ title: 'Good Omens', author_sort: ['Pratchett, Terry', 'Gaiman, Neil'] }]))!;
    expect(accepted(calibre(sorted!)).item.creators).toBe('Terry Pratchett, Neil Gaiman');
  });

  it('is nothing for a CSV, for JSON that isn’t a list of books, and for text that isn’t JSON', () => {
    expect(calibreJsonRows(catalog)).toBeNull();
    expect(calibreJsonRows('{"title":"x"}')).toBeNull();
    expect(calibreJsonRows('[1, 2, "three"]')).toBeNull();
    expect(calibreJsonRows('[{"title": ')).toBeNull();
    expect(calibreJsonRows('\uFEFF [{"title":"x","uuid":"u","pubdate":""}]')).toEqual([{ title: 'x', uuid: 'u', pubdate: '' }]);
  });
});

describe('through the Import page', () => {
  type Answer = Record<string, unknown> & { calibre?: { added: Record<string, number>; unchanged: number; notOwnedKept: number; owned?: boolean; ratingOutOfTen?: boolean; rated?: number } };
  async function call(who: Member, body: Record<string, unknown>, bindings: typeof env = env): Promise<Answer> {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request('http://nalanda.test/api/import', {
        method: 'POST',
        headers: { cookie: who.cookie, origin: 'http://nalanda.test', 'content-type': 'application/json' },
        body: JSON.stringify({ ratingMax: ratingMax(FILE), ...body }),
      }),
      bindings,
      ctx,
    );
    const text = await res.text();
    await waitOnExecutionContext(ctx);
    expect(res.status, text).toBe(200);
    return JSON.parse(text) as Answer;
  }
  const item = async (title: string) =>
    (await rows<Record<string, unknown>>('SELECT i.*, (SELECT name FROM series WHERE id = i.series_id) AS series FROM items i WHERE i.title = ?1', title))[0]!;
  const tagsOf = async (id: unknown) => (await rows<{ name: string }>('SELECT t.name FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE it.item_id = ?1 ORDER BY t.name', id)).map((t) => t.name);
  /** Everything an import can have written, as one text: no path may be anywhere in it. */
  const everything = async () =>
    JSON.stringify(
      await Promise.all(['items', 'editions', 'tags', 'custom_fields', 'series', 'reviews', 'item_history'].map((table) => rows(`SELECT * FROM ${table}`))),
    );

  it('an admin’s first import: the preview says what is new and what is left out, and the books arrive as owned e-books', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'E-books');
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Ours', libraryId: shelf.id });

    const preview = await call(asha, { libraryId: shelf.id, rows: FILE, dryRun: true });
    expect(preview).toMatchObject({
      format: 'calibre',
      mapped: 4,
      skipped: 1,
      left: { no_title: 1 },
      fresh: 4,
      merged: 0,
      calibre: { owned: true, ratingOutOfTen: true, rated: 2, notOwnedKept: 0 },
      unknown: { created: ['ASIN', 'genre', 'read'], full: [], member: [] },
    });
    expect(await rows('SELECT id FROM items')).toEqual([]); // a preview writes nothing
    expect(await listCustomFields(env.DB)).toEqual([]);

    const done = await call(asha, { libraryId: shelf.id, rows: FILE });
    expect(done).toMatchObject({ format: 'calibre', inserted: 4, merged: 0, skipped: 1, left: { no_title: 1 } });

    const dispossessed = await item('The Dispossessed');
    expect(dispossessed).toMatchObject({
      media_type: 'book',
      creators: 'Ursula K. Le Guin',
      isbn13: '9780061054884',
      formats: 'ebook',
      copies: 1,
      language: 'en',
      published: '1974-05-01',
      added_at: '2023-02-11 00:00:00',
      series: 'Hainish Cycle',
      series_number: 6,
      rating: 10,
      status: 'not_started',
      details: '{}',
      added_by: asha.id,
    });
    expect(await tagsOf(dispossessed['id'])).toEqual(['classics', 'science fiction']);
    // the rating is the importer's own review, as a Goodreads row's is (§16 #43)
    expect(await rows('SELECT user_id, rating, review FROM reviews WHERE item_id = ?1', dispossessed['id'])).toEqual([{ user_id: asha.id, rating: 10, review: null }]);
    expect(await rows('SELECT id FROM reads')).toEqual([]);
    expect(await item('Piranesi')).toMatchObject({ formats: 'audiobook', isbn10_upc: '1635575634', isbn13: null, copies: 1 });
    expect(await item('மாதொருபாகன்')).toMatchObject({ language: 'ta', formats: 'ebook' });

    // no path, no Calibre id, anywhere the import wrote
    expect(await everything()).not.toMatch(/Calibre Library|\/Users\/|C:\\\\|cover\.jpg|\.epub|\.azw3|\.m4b|0b8ad0a5|1048576/);

    // the ASIN and the custom columns are private fields: on the item's page, never on the share
    const fields = await listCustomFields(env.DB);
    expect(fields.map((f) => [f.name, f.kind, f.onShares])).toEqual([['ASIN', 'text', false], ['genre', 'text', false], ['read', 'text', false]]);
    const asin = String(fields.find((f) => f.name === 'ASIN')!.id);
    expect(JSON.parse(String(dispossessed['custom']))[asin]).toBe('B000FC11GA');
    expect(await (await as(asha, `/items/${dispossessed['id']}`)).text()).toContain('B000FC11GA');
    clearSharePageCache();
    for (const path of [`/share/${share.token}`, `/share/${share.token}/items/${dispossessed['id']}`]) {
      const body = await (await as(null, path)).text();
      expect(body, path).toContain('The Dispossessed');
      expect(body, path).not.toMatch(/B000FC11GA|ASIN|Utopian fiction|9780061054884/);
    }

    // the same file again: every book matches, nothing is added, nothing changes
    const before = await everything();
    const again = await call(asha, { libraryId: shelf.id, rows: FILE });
    expect(again).toMatchObject({ inserted: 0, merged: 4, calibre: { added: { formats: 0, isbns: 0, editions: 0, series: 0, tags: 0, ratings: 0 }, unchanged: 4 } });
    expect(await everything()).toBe(before);
    expect(await rows('SELECT id FROM items')).toHaveLength(4);
  });

  it('“Catalogue them as not owned” adds them with no copy; owned is the default', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'E-books');
    await call(asha, { libraryId: shelf.id, rows: [byTitle('Good Omens')], calibreOwned: false });
    expect(await item('Good Omens')).toMatchObject({ copies: 0, formats: 'ebook' });
    await call(asha, { libraryId: shelf.id, rows: [byTitle('Piranesi')] });
    expect(await item('Piranesi')).toMatchObject({ copies: 1 });
  });

  it('a book already here only gains: the e-book format, the file’s ISBN as another edition, its series, tags and a first rating — nothing typed is changed', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const ebooks = await createLibrary(env.DB, 'E-books');
    // the paperback on the shelf: another edition's ISBN, the household's own description, notes and tag, Ravi's rating
    const here = await createItem(
      env.DB,
      { libraryId: shelf.id, mediaType: 'book', title: 'The Dispossessed: An Ambiguous Utopia', creators: 'Le Guin, Ursula K.', isbn13: '9780575079038', formats: 'paperback', description: 'Typed by us.', notes: 'Signed.', publisher: 'Gollancz', published: '2002', language: 'en', copies: 2, details: '{}', rating: 6, addedBy: ravi.id },
    );
    await setItemTags(env.DB, here.id, ['favourites']);
    expect((await item('The Dispossessed: An Ambiguous Utopia'))['rating']).toBe(6);
    // and one catalogued by hand with no ISBN, no format, Not owned
    const bare = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'Piranesi', creators: 'Susanna Clarke', copies: 0, details: '{}' });
    // a record of the same name is never a match for an e-book
    await createItem(env.DB, { libraryId: shelf.id, mediaType: 'vinyl', title: 'Good Omens', creators: 'Terry Pratchett', copies: 1, details: '{}' });

    const preview = await call(asha, { libraryId: ebooks.id, rows: FILE, dryRun: true });
    expect(preview).toMatchObject({
      fresh: 2,
      merged: 2,
      calibre: { added: { formats: 2, isbns: 1, editions: 1, series: 1, tags: 2, ratings: 1 }, unchanged: 0, notOwnedKept: 1 },
    });
    const done = await call(asha, { libraryId: ebooks.id, rows: FILE });
    expect(done).toMatchObject({ inserted: 2, merged: 2, calibre: { added: { formats: 2, isbns: 1, editions: 1, series: 1, tags: 2, ratings: 1 }, notOwnedKept: 1 } });

    const after = await item('The Dispossessed: An Ambiguous Utopia');
    expect(after).toMatchObject({
      id: here.id,
      library_id: shelf.id, // stays on its shelf
      creators: 'Le Guin, Ursula K.',
      isbn13: '9780575079038', // its own ISBN stays
      formats: 'paperback,ebook', // gained, in the kind's order
      description: 'Typed by us.',
      notes: 'Signed.',
      publisher: 'Gollancz',
      published: '2002',
      copies: 2,
      series: 'Hainish Cycle',
      series_number: 6,
      added_at: here.addedAt, // never re-dated
      rating: 8, // the household's average: Ravi's 6 kept, Asha's 10 added
    });
    expect(await rows('SELECT format, isbn FROM editions WHERE item_id = ?1', here.id)).toEqual([{ format: 'ebook', isbn: '9780061054884' }]);
    expect(await tagsOf(here.id)).toEqual(['classics', 'favourites', 'science fiction']);
    expect(await rows('SELECT user_id, rating FROM reviews WHERE item_id = ?1 ORDER BY user_id', here.id)).toEqual(
      [{ user_id: ravi.id, rating: 6 }, { user_id: asha.id, rating: 10 }].sort((a, b) => a.user_id - b.user_id),
    );
    // the bare one took the file's ISBN and form, and is still Not owned: an import never says a book here is owned
    expect(await item('Piranesi')).toMatchObject({ id: bare.id, isbn10_upc: '1635575634', formats: 'audiobook', copies: 0 });
    expect(await rows('SELECT id FROM editions WHERE item_id = ?1', bare.id)).toEqual([]);
    // the record is untouched, and the e-book of that name was added beside it
    expect(await rows("SELECT media_type, formats FROM items WHERE title = 'Good Omens' ORDER BY id")).toEqual([{ media_type: 'vinyl', formats: '' }, { media_type: 'book', formats: 'ebook' }]);
    // the change is in the item's history under the importer's name (§16 #84)
    expect(await rows("SELECT before, after, changed_by FROM item_history WHERE item_id = ?1 AND field = 'formats'", here.id)).toEqual([{ before: 'paperback', after: 'paperback,ebook', changed_by: asha.id }]);

    // a second import finds it all there, and moves nothing — not even updated_at
    const stamp = await rows('SELECT id, updated_at, formats FROM items ORDER BY id');
    const again = await call(asha, { libraryId: ebooks.id, rows: FILE });
    expect(again).toMatchObject({ inserted: 0, merged: 4, calibre: { added: { formats: 0, isbns: 0, editions: 0, series: 0, tags: 0, ratings: 0 }, unchanged: 4 } });
    expect(await rows('SELECT id, updated_at, formats FROM items ORDER BY id')).toEqual(stamp);
    expect(await rows('SELECT id FROM editions')).toHaveLength(1);
    expect(await rows('SELECT id FROM reviews')).toHaveLength(3);
    // the book now found by the e-book's ISBN in the file is the same one: an edition's ISBN never replaces the item's
    expect((await item('The Dispossessed: An Ambiguous Utopia'))['isbn13']).toBe('9780575079038');
  });

  it('never replaces a rating or a series already there, and two rows for one book add up', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const here = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'The Dispossessed', creators: 'Ursula K. Le Guin', isbn13: '9780061054884', copies: 1, details: '{}', rating: 4, review: 'Mine.', addedBy: asha.id });
    await env.DB.prepare("INSERT INTO series (name, key) VALUES ('Ekumen', 'ekumen')").run();
    await env.DB.prepare("UPDATE items SET series_id = (SELECT id FROM series WHERE key = 'ekumen'), series_number = 5 WHERE id = ?1").bind(here.id).run();
    const twice = [byTitle('The Dispossessed'), { ...byTitle('The Dispossessed'), formats: 'm4b', tags: 'Audio' }];
    const done = await call(asha, { libraryId: shelf.id, rows: twice });
    expect(done).toMatchObject({ inserted: 0, merged: 2, calibre: { added: { formats: 2, isbns: 0, editions: 0, series: 0, tags: 2, ratings: 0 }, unchanged: 0 } });
    expect(await item('The Dispossessed')).toMatchObject({ formats: 'ebook,audiobook', rating: 4, review: 'Mine.', series: 'Ekumen', series_number: 5 });
    expect(await rows('SELECT name FROM series')).toEqual([{ name: 'Ekumen' }]); // no series made for nothing
    expect(await tagsOf(here.id)).toEqual(['audio', 'classics', 'science fiction']);
  });

  it('a new book twice in one batch is added once and adds up, as it does across two batches — whatever the boundary', async () => {
    const asha = await member('asha', 'admin');
    const dune = (extra: Record<string, string>) => calibre({ title: 'Dune', authors: 'Frank Herbert', ...extra });
    const epub = dune({ formats: '/books/Dune.epub', tags: 'Classics', isbn: '9780441013593', rating: '8', series: 'Dune', series_index: '1', publisher: 'Ace' });
    const mp3 = dune({ formats: '/books/Dune.mp3', tags: 'Audio, Classics', identifiers: 'isbn:9781427201430', rating: '4', series: 'Other', publisher: 'Macmillan Audio' });
    // the third, by the first's ISBN alone under another title: the same book, planned or already here
    const third = calibre({ title: 'Dune (Unabridged)', authors: 'Somebody Else', identifiers: 'isbn:9780441013593', formats: '/books/Dune.m4b', tags: 'Listened' });
    const look = async () => {
      const books = await rows<Record<string, unknown>>("SELECT i.id, i.title, i.formats, i.isbn13, i.publisher, i.series_number, (SELECT name FROM series WHERE id = i.series_id) AS series FROM items i WHERE i.media_type = 'book' ORDER BY id");
      return {
        books: books.map(({ id: _id, ...b }) => b),
        tags: books.length ? await tagsOf(books[0]!['id']) : [],
        editions: await rows('SELECT format, isbn FROM editions ORDER BY id'),
        reviews: await rows('SELECT user_id, rating FROM reviews ORDER BY id'),
      };
    };
    const counts = (a: Answer) => ({ inserted: a['inserted'] ?? a['fresh'], merged: a['merged'], ...a.calibre!.added, unchanged: a.calibre!.unchanged });
    const sum = (a: Record<string, unknown>, b: Record<string, unknown>) => Object.fromEntries(Object.keys(a).map((k) => [k, Number(a[k]) + Number(b[k])]));

    const shelf = await createLibrary(env.DB, 'One batch');
    const preview = await call(asha, { libraryId: shelf.id, rows: [epub, mp3, third], dryRun: true });
    const once = await call(asha, { libraryId: shelf.id, rows: [epub, mp3, third] });
    expect(counts(preview)).toEqual(counts(once));
    expect(counts(once)).toEqual({ inserted: 1, merged: 2, formats: 1, isbns: 0, editions: 1, series: 0, tags: 2, ratings: 0, unchanged: 0 });
    const oneBatch = await look();
    expect(oneBatch).toEqual({
      // the first row's fields stand; the later ones only add what it lacked
      books: [{ title: 'Dune', formats: 'ebook,audiobook', isbn13: '9780441013593', publisher: 'Ace', series: 'Dune', series_number: 1 }],
      tags: ['audio', 'classics', 'listened'],
      editions: [{ format: 'audiobook', isbn: '9781427201430' }],
      reviews: [{ user_id: asha.id, rating: 8 }],
    });

    // the same rows over two batches: the same book, and the same counts summed
    await env.DB.prepare('DELETE FROM items').run();
    await env.DB.prepare('DELETE FROM series').run();
    const first = await call(asha, { libraryId: shelf.id, rows: [epub] });
    const second = await call(asha, { libraryId: shelf.id, rows: [mp3, third] });
    expect(await look()).toEqual(oneBatch);
    expect(sum(counts(first), counts(second))).toEqual(counts(once));
  });

  it('takes tags only up to the fifty an item holds — on a book here, and on one the batch adds — and says how many books were full', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    const many = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
    const here = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'Kindred', creators: 'Octavia E. Butler', copies: 1, details: '{}' });
    await setItemTags(env.DB, here.id, many(49, 'own'));
    const file = [
      calibre({ title: 'Kindred', authors: 'Octavia E. Butler', tags: 'x, y' }),
      calibre({ title: 'Dune', authors: 'Frank Herbert', formats: 'Dune.epub', tags: many(50, 'd').join(', ') }),
      calibre({ title: 'Dune', authors: 'Frank Herbert', formats: 'Dune.mp3', tags: 'audio' }),
    ];
    const preview = await call(asha, { libraryId: shelf.id, rows: file, dryRun: true });
    expect(preview).toMatchObject({ fresh: 1, merged: 2, tagsFull: 2 });
    const done = await call(asha, { libraryId: shelf.id, rows: file });
    expect(done).toMatchObject({ inserted: 1, merged: 2, tagsFull: 2 });
    expect(await tagsOf(here.id)).toEqual([...many(49, 'own'), 'x'].sort());
    const dune = await item('Dune');
    expect(dune).toMatchObject({ formats: 'ebook,audiobook' });
    expect(await tagsOf(dune['id'])).toEqual(many(50, 'd').sort());
  });

  it('an ISBN-10 here and the file’s ISBN-13 for the same edition are one number: no "also held as" edition for it', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    // Piranesi's ISBN-10 1635575634 is the EAN 9781635575637
    const here = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'Piranesi', creators: 'Susanna Clarke', isbn10Upc: '1635575634', copies: 1, details: '{}' });
    const done = await call(asha, { libraryId: shelf.id, rows: [{ ...byTitle('Piranesi'), identifiers: 'isbn:9781635575637' }] });
    expect(done).toMatchObject({ merged: 1, calibre: { added: { editions: 0, isbns: 0 } } });
    expect(await rows('SELECT id FROM editions WHERE item_id = ?1', here.id)).toEqual([]);
  });

  it('a member’s import: the rating is theirs, and the columns that would need a new field are left out and named', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'E-books');
    const done = await call(ravi, { libraryId: shelf.id, rows: [byTitle('The Dispossessed')] });
    expect(done).toMatchObject({ inserted: 1, unknown: { created: [], member: ['ASIN', 'genre', 'read'] } });
    expect(await listCustomFields(env.DB)).toEqual([]);
    const made = await item('The Dispossessed');
    expect(made).toMatchObject({ added_by: ravi.id, custom: '{}' });
    expect(await rows('SELECT user_id, rating FROM reviews WHERE item_id = ?1', made['id'])).toEqual([{ user_id: ravi.id, rating: 10 }]);
    // Asha's import of the same file adds her rating beside his, and replaces nothing
    await call(asha, { libraryId: shelf.id, rows: [byTitle('The Dispossessed')], ratingMax: 5 });
    expect(await rows('SELECT user_id, rating FROM reviews WHERE item_id = ?1 ORDER BY id', made['id'])).toEqual([{ user_id: ravi.id, rating: 10 }, { user_id: asha.id, rating: 10 }]);
  });

  it('records no reading, and a rating it adds to a book here is an import’s — never today’s news to a connection', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'The Dispossessed', creators: 'Ursula K. Le Guin', copies: 1, details: '{}' });
    await createConnectionView(env.DB, { name: 'Shared', libraryId: null, mediaType: null, status: null, owned: null });
    await env.DB.prepare('DELETE FROM activity_log').run();
    await env.DB.prepare('DELETE FROM member_activity').run();
    await call(asha, { libraryId: shelf.id, rows: [byTitle('The Dispossessed')] });
    expect((await item('The Dispossessed'))['rating']).toBe(10);
    // inside the import's marker (§16 #40): a rating on a book never finished is left out of both feeds
    expect(await rows('SELECT kind FROM activity_log')).toEqual([]);
    expect(await rows('SELECT kind FROM member_activity')).toEqual([]);
    expect(await rows('SELECT id FROM reads')).toEqual([]);
    expect(await rows('SELECT id FROM reading_progress')).toEqual([]);
    expect(await rows('SELECT * FROM import_in_progress')).toEqual([]); // the marker never outlasts the batch
    expect(await rows('SELECT * FROM acting')).toEqual([]);
  });

  it('leaves a row over a field’s limit out whole and counts it as every importer does — a book here it matches gains nothing (§16 #123)', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'E-books');
    const kindred = await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: 'Kindred', creators: 'Octavia E. Butler', isbn13: '9780807083697', formats: 'paperback', copies: 1, details: '{}' });
    const file = [
      ...FILE,
      calibre({ title: 'x'.repeat(501), authors: 'Somebody' }),
      calibre({ title: 'Long blurb', authors: 'Somebody', comments: `<p>${'d'.repeat(10_001)}</p>` }),
      // the book here, by its ISBN — with a publisher too long, so nothing of the row reaches it
      calibre({ title: 'Kindred', authors: 'Octavia E. Butler', isbn: '9780807083697', publisher: 'p'.repeat(501), formats: 'epub', tags: 'from calibre' }),
    ];
    const tooLong = [
      { reason: 'a title longer than 500 characters', rows: 1 },
      { reason: 'a description longer than 10,000 characters', rows: 1 },
      { reason: 'a publisher longer than 500 characters', rows: 1 },
    ];
    const preview = await call(asha, { libraryId: shelf.id, rows: file, dryRun: true });
    expect(preview).toMatchObject({ format: 'calibre', mapped: 4, skipped: 4, left: { no_title: 1 }, tooLong, fresh: 4, merged: 0 });
    const done = await call(asha, { libraryId: shelf.id, rows: file });
    expect(done).toMatchObject({ inserted: 4, merged: 0, skipped: 4, left: { no_title: 1 }, tooLong });
    expect(await rows('SELECT title FROM items WHERE title = ?1 OR length(title) > 500', 'Long blurb')).toEqual([]);
    expect(await item('Kindred')).toMatchObject({ id: kindred.id, formats: 'paperback', publisher: null });
    expect(await tagsOf(kindred.id)).toEqual([]);
  });

  it('costs no more D1 calls than a Goodreads batch of the same shape, however many books match', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Fiction');
    for (let i = 0; i < 20; i++) await createItem(env.DB, { libraryId: shelf.id, mediaType: 'book', title: `Book ${i}`, creators: 'Someone Else', copies: 1, details: '{}' });
    const calls = async (list: Array<Record<string, string>>) => {
      const budget: Budget = { left: 1000 };
      await call(asha, { libraryId: shelf.id, rows: list }, { ...env, DB: budgeted(env.DB, budget) });
      return 1000 - budget.left;
    };
    const matchAndNew = (n: number, tag: string) => [
      ...Array.from({ length: n }, (_, i) => calibre({ title: `Book ${i}`, authors: 'Someone Else', tags: tag, series: `S${i}`, rating: '8', isbn: `97800000000${String(i).padStart(2, '0')}` })),
      calibre({ title: `New ${tag}`, authors: 'Someone New', uuid: 'u' }),
    ];
    const one = await calls(matchAndNew(1, 'a'));
    const twenty = await calls(matchAndNew(20, 'b'));
    expect(twenty).toBe(one);
    const goodreads = await calls([
      { Title: 'Book 1', Author: 'Someone Else', 'Exclusive Shelf': 'read', 'My Rating': '4', 'Date Read': '2020/01/01' },
      { Title: 'New g', Author: 'Someone New', 'Exclusive Shelf': 'to-read' },
    ]);
    expect(one).toBeLessThanOrEqual(goodreads);
    expect(one).toBeLessThanOrEqual(7);
  });
});
