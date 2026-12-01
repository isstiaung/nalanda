// Things printed on paper (ARCH.md §16 #110): an item's catalogue card, a shelf page's cards on one sheet, and a
// sheet of bookplates. Held here: every one is a signed-in page any member may use and nobody else; a card carries
// the catalogue's own facts, the shelf and where the item is kept, and nothing else the household keeps about it —
// it may be left in a book that gets lent; the typed bookplate line is shown as text and stored nowhere; and the
// pages print through a listener and a stylesheet, never an inline handler.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { saveFederationSettings } from '../src/db/federation';
import { createLibrary, createLoan, createShare } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import { MAX_PLATE_TEXT, PLATES_PER_SHEET, plateText, platesPerSheet, toCatalogueCard } from '../src/lib/cards';
import { newShareToken } from '../src/lib/share';
import app from '../src/index';
import { clearSharePageCache } from '../src/routes/share';
import { as, book, html, member, rows, type Member } from './member-helpers';

/** How many D1 calls a signed-in GET makes — a batch is one (§16 #37). */
async function calls(who: Member, path: string): Promise<number> {
  const budget = { left: 1000 };
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`http://nalanda.test${path}`, { headers: { cookie: who.cookie } }), { ...env, DB: budgeted(env.DB, budget) } as Bindings, ctx);
  await waitOnExecutionContext(ctx);
  expect(res.status, path).toBe(200);
  await res.text();
  return 1000 - budget.left;
}

/** What the household keeps about a book that must never be on paper inside it. */
const NEVER = {
  notes: 'NEVER-NOTES gift from Meera, inscribed',
  review: 'NEVER-REVIEW loved it',
  borrower: 'NEVER-BORROWER Kavya',
  loanNote: 'NEVER-LOAN-NOTE back by Pongal',
  description: 'NEVER-DESCRIPTION a long blurb',
};

/** A household, and one book with every field a card may carry and every one it may not. */
async function household() {
  const asha = await member('asha', 'admin');
  const ravi = await member('ravi');
  const shelf = await createLibrary(env.DB, 'Study & hall');
  await env.DB.prepare("INSERT INTO series (id, name, key) VALUES (7, 'Hainish Cycle', 'hainish cycle')").run();
  const item = await book(asha, {
    libraryId: shelf.id,
    title: 'The Dispossessed <i>',
    creators: 'Ursula K. Le Guin',
    publisher: 'Harper & Row',
    published: 'May 1974',
    isbn13: '9780060125639',
    isbn10Upc: '0060125632',
    formats: 'hardcover,ebook',
    seriesId: 7,
    seriesNumber: 5,
    location: 'Study, 2nd shelf',
    notes: NEVER.notes,
    description: NEVER.description,
    purchasePrice: 7654321,
    purchaseCurrency: 'INR',
    copies: 3,
  });
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tags (name) VALUES ('anarchism'), ('sf')"),
    env.DB.prepare('INSERT INTO item_tags (item_id, tag_id) SELECT ?1, id FROM tags').bind(item.id),
    env.DB.prepare("INSERT INTO reviews (item_id, user_id, rating, review, reviewed_at) VALUES (?1, ?2, 9, ?3, datetime('now'))").bind(item.id, asha.id, NEVER.review),
    env.DB.prepare("INSERT INTO reads (item_id, reader_id, status, began_on, ended_on) VALUES (?1, ?2, 'completed', date('now', '-40 days'), date('now', '-33 days'))").bind(item.id, asha.id),
    env.DB.prepare('UPDATE items SET rating = 9, review = ?2, status = \'completed\', read_count = 1 WHERE id = ?1').bind(item.id, NEVER.review),
  ]);
  await createLoan(env.DB, { itemId: item.id, borrower: NEVER.borrower, note: NEVER.loanNote });
  return { asha, ravi, shelf, item };
}

/** The sheet as printed: everything inside .print-sheet, which is all the print stylesheet leaves on the page. */
const sheetOf = (page: string) => /<div class="print-sheet[^"]*">([\s\S]*?)<\/div>(?=<p class="muted no-print">|<div class="no-print">|<\/div><\/main>)/.exec(page)?.[1] ?? '';
const textOf = (markup: string) => markup.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim();

describe('what a catalogue card carries', () => {
  it('is a whitelist: these keys and no others', async () => {
    const { item } = await household();
    const card = toCatalogueCard(item, { shelf: 'Study & hall', series: { name: 'Hainish Cycle' }, tags: ['anarchism', 'sf'] });
    expect(Object.keys(card).sort()).toEqual(['barcode', 'creators', 'formats', 'id', 'isbn', 'location', 'mediaType', 'publisher', 'series', 'shelf', 'tags', 'title', 'year']);
    expect(card).toEqual({
      id: item.id,
      mediaType: 'book',
      title: 'The Dispossessed <i>',
      creators: 'Ursula K. Le Guin',
      publisher: 'Harper & Row',
      year: '1974',
      isbn: '9780060125639',
      barcode: '0060125632',
      formats: ['Hardcover', 'Ebook'],
      series: { name: 'Hainish Cycle', number: '5' },
      tags: ['anarchism', 'sf'],
      shelf: 'Study & hall',
      location: 'Study, 2nd shelf',
    });
    // nothing private rides along in any value
    const all = JSON.stringify(card);
    for (const no of [...Object.values(NEVER), '7654321', 'INR']) expect(all).not.toContain(no);
  });

  it('leaves out what the item doesn’t have', async () => {
    const asha = await member('asha', 'admin');
    const bare = await book(asha, { title: 'Untitled', length: null });
    expect(toCatalogueCard(bare)).toEqual({
      id: bare.id, mediaType: 'book', title: 'Untitled', creators: null, publisher: null, year: null, isbn: null, barcode: null,
      formats: [], series: null, tags: [], shelf: null, location: null,
    });
  });
});

describe('an item’s catalogue card', () => {
  it('prints the catalogue’s facts, the shelf and where it is kept — for a member and an admin alike', async () => {
    const { asha, ravi, item } = await household();
    for (const who of [asha, ravi]) {
      const res = await as(who, `/items/${item.id}/card`);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const page = await res.text();
      const sheet = sheetOf(page);
      expect(textOf(sheet)).toBe(
        `№ ${String(item.id).padStart(6, '0')} Book · Hardcover · Ebook Ursula K. Le Guin The Dispossessed <i> Harper & Row, 1974 ` +
          'Series Hainish Cycle · 5 ISBN 9780060125639 Barcode 0060125632 Tags anarchism · sf Shelf Study & hall Kept Study, 2nd shelf',
      );
      // what a member typed is text, never markup
      expect(sheet).toContain('<h2 class="cat-title">The Dispossessed &lt;i&gt;</h2>');
      // no cover, no link, no control inside what is printed
      expect(sheet).not.toMatch(/<img|<a |<button|<input/);
      // a preview with a Print button a listener presses, and a way back
      expect(page).toContain('<button type="button" class="print-button" data-print="true">Print</button>');
      expect(page).toContain(`<a href="/items/${item.id}" class="btn">Back to the item</a>`);
      expect(page).not.toMatch(/\son[a-z]+="/);
    }
  });

  it('never carries notes, money, the copy count, a review or rating, a read, or a loan and its borrower', async () => {
    const { asha, ravi, item } = await household();
    for (const who of [asha, ravi]) {
      const page = await html(who, `/items/${item.id}/card`);
      const main = /<main[\s\S]*<\/main>/.exec(page)![0];
      for (const no of [...Object.values(NEVER), '7654321', '76,543', 'INR', '₹', '★', 'Lent', 'Completed', '3 copies']) expect(main, no).not.toContain(no);
      // not the dates of the read either
      const { began, ended } = (await rows<{ began: string; ended: string }>('SELECT began_on AS began, ended_on AS ended FROM reads'))[0]!;
      for (const date of [began, ended]) expect(main, date).not.toContain(date);
    }
  });

  it('labels a book’s only number as its ISBN, and a record’s as its barcode', async () => {
    const { asha, shelf } = await household();
    const old = await book(asha, { libraryId: shelf.id, title: 'Old paperback', isbn10Upc: '0140449132' });
    const record = await book(asha, { libraryId: shelf.id, title: 'Kind of Blue', mediaType: 'vinyl', isbn10Upc: '074646493519', mediaCondition: 'VG+', sleeveCondition: 'VG' });
    expect(textOf(sheetOf(await html(asha, `/items/${old.id}/card`)))).toContain('ISBN 0140449132 Shelf');
    const sleeve = textOf(sheetOf(await html(asha, `/items/${record.id}/card`)));
    expect(sleeve).toContain('Vinyl');
    expect(sleeve).toContain('Barcode 074646493519');
    // a record's condition is never on paper
    expect(sleeve).not.toMatch(/VG|Condition/i);
  });

  it('is a 404 for an item that isn’t there, and for an id that is no id', async () => {
    const { asha, ravi, item } = await household();
    for (const who of [asha, ravi]) {
      for (const path of [`/items/${item.id + 100}/card`, '/items/abc/card', '/items/1.5/card', '/items/-1/card']) {
        expect((await as(who, path)).status, path).toBe(404);
      }
    }
  });

  it('is linked from the item page', async () => {
    const { ravi, item } = await household();
    expect(await html(ravi, `/items/${item.id}`)).toContain(`<a href="/items/${item.id}/card" class="btn btn-quiet">Print catalogue card</a>`);
  });
});

describe('a shelf page’s cards', () => {
  async function shelfOf(count: number) {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Books');
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO items (library_id, media_type, title, copies, location, notes, details)
       SELECT ?1, CASE WHEN i % 10 = 0 THEN 'vinyl' ELSE 'book' END, 'Title ' || printf('%03d', i), i % 2, 'Loft box ' || i, 'NEVER-NOTES ' || i, '{}' FROM n`,
    )
      .bind(shelf.id, count)
      .run();
    return { asha, ravi, shelf };
  }
  const titles = (page: string) => [...sheetOf(page).matchAll(/<h2 class="cat-title">([^<]*)<\/h2>/g)].map((m) => m[1]);

  it('prints the same sixty the shelf’s address lists — its filters, sort and page — for a member and an admin', async () => {
    const { asha, ravi, shelf } = await shelfOf(130);
    for (const who of [asha, ravi]) {
      const first = await html(who, `/libraries/${shelf.id}/cards?sort=title`);
      expect(titles(first)).toHaveLength(60);
      expect(titles(first)[0]).toBe('Title 001');
      expect(first).toContain('BOOKS · 60 CARDS OF 130');
      const third = await html(who, `/libraries/${shelf.id}/cards?sort=title&page=3`);
      expect(titles(third)).toEqual(Array.from({ length: 10 }, (_, i) => `Title ${121 + i}`));
      // a filter: the records only, and where each is kept
      const records = await html(who, `/libraries/${shelf.id}/cards?type=vinyl&sort=title`);
      expect(titles(records)).toEqual(Array.from({ length: 13 }, (_, i) => `Title ${String((i + 1) * 10).padStart(3, '0')}`));
      expect(textOf(sheetOf(records))).toContain('Shelf Books Kept Loft box 10');
      expect(records).not.toContain('NEVER-NOTES');
      // the way back, and the other pages of cards, keep the shelf's address
      expect(third).toContain(`<a href="/libraries/${shelf.id}?sort=title&amp;page=3" class="btn">Back to the shelf</a>`);
      expect(third).toContain(`href="/libraries/${shelf.id}/cards?sort=title&amp;page=2"`);
      // reached from the spines or the covers, the way back returns to them — and so do the other pages of cards
      const fromSpines = await html(who, `/libraries/${shelf.id}/cards?sort=title&view=spines&page=3`);
      expect(titles(fromSpines)).toEqual(titles(third));
      expect(fromSpines).toContain(`<a href="/libraries/${shelf.id}?sort=title&amp;view=spines&amp;page=3" class="btn">Back to the shelf</a>`);
      expect(fromSpines).toContain(`href="/libraries/${shelf.id}/cards?sort=title&amp;view=spines&amp;page=2"`);
      // a view that isn't one is no part of the address
      expect(await html(who, `/libraries/${shelf.id}/cards?sort=title&view=zzz&page=3`)).toContain(`<a href="/libraries/${shelf.id}?sort=title&amp;page=3" class="btn">Back to the shelf</a>`);
    }
  });

  it('is linked from the shelf page with its filters, sort, page and display', async () => {
    const { asha, shelf } = await shelfOf(70);
    expect(await html(asha, `/libraries/${shelf.id}?sort=title&owned=1&view=spines`)).toContain(`<a href="/libraries/${shelf.id}/cards?owned=1&amp;sort=title&amp;view=spines" class="btn">Print cards</a>`);
    expect(await html(asha, `/libraries/${shelf.id}?page=2&view=grid`)).toContain(`<a href="/libraries/${shelf.id}/cards?view=grid&amp;page=2" class="btn">Print cards</a>`);
    expect(await html(asha, `/libraries/${shelf.id}?page=2`)).toContain(`<a href="/libraries/${shelf.id}/cards?page=2" class="btn">Print cards</a>`);
    // nothing listed, nothing to print
    expect(await html(asha, `/libraries/${shelf.id}?q=nothing-matches`)).not.toContain('Print cards');
    const none = await html(asha, `/libraries/${shelf.id}/cards?q=nothing-matches`);
    expect(none).toContain('Nothing on this page of the shelf to print.');
    expect(none).not.toContain('print-sheet');
  });

  it('honours a saved view, and stays well inside the D1 budget', async () => {
    const { asha, ravi, shelf } = await shelfOf(70);
    const saved = await as(asha, `/libraries/${shelf.id}/views`, { body: { name: 'Records', params: 'type=vinyl&sort=title' } });
    const viewId = /saved=(\d+)/.exec(saved.headers.get('location') ?? '')?.[1];
    expect(titles(await html(ravi, `/libraries/${shelf.id}/cards?saved=${viewId}`))).toHaveLength(7);
    expect(await calls(ravi, `/libraries/${shelf.id}/cards?sort=title`)).toBeLessThan(15);
    expect(await calls(asha, `/items/1/card`)).toBeLessThan(15);
  });

  it('is a 404 for a shelf that isn’t there', async () => {
    const { ravi, shelf } = await shelfOf(1);
    for (const path of [`/libraries/${shelf.id + 9}/cards`, '/libraries/abc/cards']) expect((await as(ravi, path)).status, path).toBe(404);
  });
});

describe('bookplates', () => {
  const plates = (page: string) => [...page.matchAll(/<div class="plate"( aria-hidden="true")?>([\s\S]*?)<\/div>/g)].map((m) => ({ hidden: !!m[1], inner: m[2]! }));

  it('is a page for a member and an admin: a sheet of Ex libris plates with a line to sign when the household has no name', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    for (const who of [asha, ravi]) {
      const res = await as(who, '/bookplates');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const page = await res.text();
      const all = plates(page);
      expect(all).toHaveLength(6);
      for (const p of all) expect(p.inner).toBe('<span class="plate-ex">Ex libris</span><span class="plate-line"></span><span class="plate-no">№</span>');
      // one plate is read out, not six
      expect(all.map((p) => p.hidden)).toEqual([false, true, true, true, true, true]);
      expect(page).toContain('<button type="button" class="print-button" data-print="true">Print</button>');
      expect(page).not.toMatch(/\son[a-z]+="/);
      // and it is in the sidebar, for both
      expect(page).toContain('<a href="/bookplates" class="nav-link active" aria-current="page"><span>Bookplates</span></a>');
    }
  });

  it('carries the household’s name as its connections know it, unless a line is typed for this sheet', async () => {
    const ravi = await member('ravi');
    await saveFederationSettings(env.DB, { householdName: 'The Rajagopals & co', baseUrl: 'https://a.example' });
    const named = await html(ravi, '/bookplates?per=4');
    expect(plates(named)).toHaveLength(4);
    for (const p of plates(named)) expect(p.inner).toContain('<span class="plate-name">The Rajagopals &amp; co</span>');
    expect(named).toContain('value="The Rajagopals &amp; co"');
    expect(named).toContain('class="print-sheet plate-sheet plates-4"');

    const typed = await html(ravi, `/bookplates?per=12&text=${encodeURIComponent('From the shelves of Asha')}`);
    expect(plates(typed)).toHaveLength(12);
    for (const p of plates(typed)) expect(p.inner).toContain('<span class="plate-name">From the shelves of Asha</span>');
    expect(typed).not.toContain('Rajagopals');
    // cleared on purpose: a line to sign, not the household's name back
    expect(plates(await html(ravi, '/bookplates?text='))[0]!.inner).toContain('plate-line');
  });

  it('shows the typed line as text — never markup — cut to length, and stores it nowhere', async () => {
    const ravi = await member('ravi');
    const hostile = '<script>alert(1)</script>"><img src=x onerror=alert(2)>';
    const page = await html(ravi, `/bookplates?text=${encodeURIComponent(hostile)}`);
    expect(page).not.toContain('<script>alert');
    expect(page).not.toContain('<img src=x');
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(page).not.toMatch(/\son[a-z]+="/);

    const long = 'x'.repeat(500);
    const cut = await html(ravi, `/bookplates?text=${long}`);
    expect(cut).toContain(`<span class="plate-name">${'x'.repeat(MAX_PLATE_TEXT)}</span>`);
    expect(cut).not.toContain('x'.repeat(MAX_PLATE_TEXT + 1));

    // the next visit knows nothing of it, and no table holds it
    await html(ravi, '/bookplates?text=REMEMBER-ME-NOT');
    expect(await html(ravi, '/bookplates')).not.toContain('REMEMBER-ME-NOT');
    const tables = await rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'items_fts%' AND name NOT LIKE 'd1_%'");
    expect(tables.length).toBeGreaterThan(20);
    for (const { name } of tables) {
      const kept = await rows(`SELECT * FROM "${name}"`);
      expect(JSON.stringify(kept), name).not.toContain('REMEMBER-ME-NOT');
    }
  });

  it('takes only the sheet sizes it offers, and one line of text', () => {
    expect(PLATES_PER_SHEET).toEqual([4, 6, 9, 12]);
    for (const per of PLATES_PER_SHEET) expect(platesPerSheet(String(per))).toBe(per);
    for (const odd of [undefined, null, '', '5', '1000000', '6; drop', '06', '-4']) expect(platesPerSheet(odd)).toBe(6);
    expect(plateText(undefined)).toBeUndefined();
    expect(plateText('')).toBe('');
    expect(plateText('  The\tRajagopals\r\n of   Chennai  ')).toBe('The Rajagopals of Chennai');
    expect(plateText('அ'.repeat(200))).toBe('அ'.repeat(MAX_PLATE_TEXT));
    expect([...plateText('📚'.repeat(200))!]).toHaveLength(MAX_PLATE_TEXT); // cut by character, never mid-emoji
  });
});

describe('the pages on paper', () => {
  it('send a signed-out request where every protected page sends it', async () => {
    const { item, shelf } = await household();
    for (const path of [`/items/${item.id}/card`, `/libraries/${shelf.id}/cards`, '/bookplates', '/bookplates?text=hello']) {
      const res = await as(null, path);
      expect(res.status, path).toBe(302);
      expect(res.headers.get('location'), path).toBe('/login');
      expect(await res.text(), path).not.toContain('Dispossessed');
    }
  });

  it('print through a listener and the stylesheet: the sheet alone, black on white whatever the theme', async () => {
    const js = await (await env.ASSETS.fetch('http://nalanda.test/app.js')).text();
    expect(js).toContain("e.target.closest('button[data-print]')) window.print();");
    const css = await (await env.ASSETS.fetch('http://nalanda.test/app.css')).text();
    const print = css.slice(css.lastIndexOf('@media print {'));
    expect(print).toContain('html:has(.print-sheet) :is(.sidebar, .mobile-bar, .skip-link, .app-status, .no-print) { display: none !important; }');
    for (const token of ['--paper: #fff', '--surface: #fff', '--ink: #000', '--ink-2: #000', '--line-strong: #000', '--accent: #000', '--stamp: #000']) expect(print, token).toContain(token);
    // a card and a plate are never split across two sheets
    expect(css).toMatch(/\.cat-card \{[^}]*break-inside: avoid;/);
    expect(css).toMatch(/\.plate \{[^}]*break-inside: avoid;/);
  });

  it('are the app’s alone: a share page links to none of them and prints no card', async () => {
    const { shelf } = await household();
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Ours', libraryId: shelf.id });
    clearSharePageCache();
    const page = await html(null, `/share/${share.token}`);
    expect(page).toContain('The Dispossessed');
    for (const no of ['/card', '/cards', '/bookplates', 'cat-card', 'Study, 2nd shelf']) expect(page).not.toContain(no);
    for (const path of [`/share/${share.token}/cards`, `/share/${share.token}/bookplates`]) expect((await as(null, path)).status).toBe(404);
  });
});
