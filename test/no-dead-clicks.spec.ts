// What a count, a label or a row opens (ARCH.md §16 #137): the places a tap did nothing, each held to where it now
// goes — and the share page held to none of it, since every one of these is a link into the app.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary, createLoan, createShare, updateItem } from '../src/db/queries';
import app from '../src/index';
import { budgeted } from '../src/federation/budget';
import { newShareToken } from '../src/lib/share';
import { addressIn } from '../src/views/components';
import { instanceA, makeKeys, sessionCookie } from './federation-helpers';

const plain = instanceA(env);
const html = async (path: string, cookie?: string) => {
  const res = await plain.get(path, cookie);
  expect(res.status, path).toBe(200);
  return res.text();
};

async function twoShelves() {
  const books = await createLibrary(env.DB, 'Books');
  const games = await createLibrary(env.DB, 'Games');
  const owned = await createItem(env.DB, { libraryId: books.id, title: 'On the shelf', creators: 'Ada Palmer', mediaType: 'book', copies: 1 });
  const logged = await createItem(env.DB, { libraryId: books.id, title: 'Read from the library', mediaType: 'book', copies: 0 });
  const game = await createItem(env.DB, { libraryId: games.id, title: 'Go', mediaType: 'boardgame', copies: 1 });
  return { books, games, owned, logged, game };
}

describe('every shelf, by holding', () => {
  it('lists across shelves what the Overview’s Owned and Not owned count, and the tiles open it', async () => {
    const { books } = await twoShelves();
    const cookie = await sessionCookie('member');
    const overview = await html('/', cookie);
    expect(overview).toContain('<a class="stat" href="/items?owned=1">');
    expect(overview).toContain('<a class="stat" href="/items?owned=0">');

    const owned = await html('/items?owned=1', cookie);
    expect(owned).toContain('On the shelf');
    expect(owned).toContain('Go');
    expect(owned).not.toContain('Read from the library');
    expect(owned).toContain('2 ITEMS');
    expect(owned).toMatch(/<a href="\/items\?owned=1" class="active" aria-current="page">\s*Owned/);
    // each row says which shelf it is on
    expect(owned).toContain('<td class="num hide-sm col-shelf">Books</td>');

    const logged = await html('/items?owned=0', cookie);
    expect(logged).toContain('Read from the library');
    expect(logged).not.toContain('On the shelf');
    expect(await html('/items', cookie)).toContain('3 ITEMS');
    expect(await html('/items?owned=nonsense', cookie)).toContain('3 ITEMS');
    void books;
  });

  it('with one shelf, the tiles open that shelf filtered', async () => {
    const shelf = await createLibrary(env.DB, 'Books');
    await createItem(env.DB, { libraryId: shelf.id, title: 'One', mediaType: 'book', copies: 1 });
    await createItem(env.DB, { libraryId: shelf.id, title: 'Two', mediaType: 'book', copies: 0 });
    const overview = await html('/', await sessionCookie('member'));
    expect(overview).toContain(`<a class="stat" href="/libraries/${shelf.id}?owned=1">`);
    expect(overview).toContain(`<a class="stat" href="/libraries/${shelf.id}?owned=0">`);
  });

  it('is signed-in only, and costs the same D1 calls whatever its length — four of its own', async () => {
    await twoShelves();
    expect((await plain.get('/items?owned=1')).status).not.toBe(200);
    const cookie = await sessionCookie('member');
    const calls = async (path: string) => {
      const counter = { left: 1000 };
      const ctx = createExecutionContext();
      const res = await app.fetch(new Request(`https://a.example${path}`, { headers: { cookie } }), { ...env, DB: budgeted(env.DB, counter) }, ctx);
      await waitOnExecutionContext(ctx);
      expect(res.status, path).toBe(200);
      return 1000 - counter.left;
    };
    const few = await calls('/items?owned=1');
    const shelf = await createLibrary(env.DB, 'More');
    for (let i = 0; i < 30; i++) await createItem(env.DB, { libraryId: shelf.id, title: `Extra ${i}`, mediaType: 'book', copies: 1 });
    expect(await calls('/items?owned=1')).toBe(few);
    // the session's one, and its own four: count, items, shelves (which the sidebar reuses) and flags
    expect(few).toBeLessThanOrEqual(5);
  });
});

describe('an item’s page', () => {
  it('links its shelf above the title, its status, type and location to the shelf filtered, its cover to the full image', async () => {
    const { books, owned } = await twoShelves();
    await updateItem(env.DB, owned.id, { location: 'Loft, box 3', notes: 'Bought at https://example.org/shop?id=1. See also javascript:alert(1) and ftp://x.example/y' });
    const cookie = await sessionCookie('admin');
    const page = await html(`/items/${owned.id}`, cookie);
    expect(page).toMatch(new RegExp(`<hgroup><p class="eyebrow item-shelf"><a href="/libraries/${books.id}">Books</a></p><h1>On the shelf</h1>`));
    expect(page).toContain(`<a class="pill" href="/libraries/${books.id}?status=not_started">Not started</a>`);
    expect(page).toContain(`<a href="/libraries/${books.id}?type=book">Book</a>`);
    expect(page).toContain(`<a href="/libraries/${books.id}?q=Loft%2C%20box%203">Loft, box 3</a>`);
    // a note's web address is a link that leaves with no referrer; its full stop stays outside; nothing else is linked
    expect(page).toContain('Bought at <a href="https://example.org/shop?id=1" target="_blank" rel="noopener noreferrer">https://example.org/shop?id=1</a>. See also javascript:alert(1) and ftp://x.example/y');
    expect(page).not.toContain('href="javascript:');
    expect(page).not.toContain('href="ftp:');
    // the location's link finds the item
    expect(await html(`/libraries/${books.id}?q=Loft%2C%20box%203`, cookie)).toContain('On the shelf');
  });

  it('ends a note’s address where the address ends', () => {
    // a sentence's punctuation is not the address's; a bracket the address opened is
    expect(addressIn('https://example.org/a.')).toBe('https://example.org/a');
    expect(addressIn('https://example.org/a),')).toBe('https://example.org/a');
    expect(addressIn('https://en.wikipedia.org/wiki/Dune_(novel)')).toBe('https://en.wikipedia.org/wiki/Dune_(novel)');
    expect(addressIn('https://en.wikipedia.org/wiki/Dune_(novel)).')).toBe('https://en.wikipedia.org/wiki/Dune_(novel)');
    expect(addressIn('https://example.com/?q=[1]')).toBe('https://example.com/?q=[1]');
    expect(addressIn('https://example.com/a]')).toBe('https://example.com/a');
    expect(addressIn('https://example.com/किताब।')).toBe('https://example.com/किताब');
    expect(addressIn('https://')).toBe('https://'); // not an address: LinkedText leaves it as text
    expect(URL.canParse('https://')).toBe(false);
  });

  it('opens mail or the dialler for a borrower’s contact only when it is one', async () => {
    const { owned, game } = await twoShelves();
    const shelf = await createLibrary(env.DB, 'Lent out');
    const more = async (title: string) => createItem(env.DB, { libraryId: shelf.id, title, mediaType: 'book', copies: 1 });
    const contacts: Array<[string, string | null]> = [
      ['meera@example.com', 'mailto:meera@example.com'],
      ['+91 98765 43210', 'tel:+919876543210'],
      ['(020) 7946-0958', 'tel:02079460958'],
      ['2026-12-31', null], // a date
      ['192.168.1.10', null], // a network address
      ['560 001', null], // a postcode
      ['https://x.example/@a.b', null],
      ['meera@example.com.', null], // not the whole of it: left as typed
      ['ask at the desk', null],
    ];
    const items = [owned, game];
    while (items.length < contacts.length) items.push(await more(`Lent ${items.length}`));
    for (const [i, [contact]] of contacts.entries()) await createLoan(env.DB, { itemId: items[i]!.id, borrower: `Borrower ${i}`, contact });
    const page = await html('/loans', await sessionCookie('member'));
    for (const [contact, href] of contacts) {
      if (href) expect(page, contact).toContain(`<a href="${href}">${contact}</a>`);
      else expect(page, contact).toContain(` · ${contact}</small>`);
    }
    expect(page.match(/href="(mailto|tel):/g)).toHaveLength(3);
  });

  it('says Lent as a link to Loans, in the page and in the shelf’s table', async () => {
    const { books, owned } = await twoShelves();
    await createLoan(env.DB, { itemId: owned.id, borrower: 'Meera' });
    const cookie = await sessionCookie('member');
    expect(await html(`/items/${owned.id}`, cookie)).toMatch(/<a href="\/loans" class="pill lent">\s*Lent\s*<\/a>/);
    expect(await html(`/libraries/${books.id}`, cookie)).toMatch(/<a class="pill lent" href="\/loans">\s*Lent\s*<\/a>/);
  });

  it('has a way out of Edit without saving, and lands “rate it from Edit” on the rating', async () => {
    const { owned } = await twoShelves();
    const cookie = await sessionCookie('admin');
    const edit = await html(`/items/${owned.id}/edit`, cookie);
    expect(edit).toContain(`<a href="/items/${owned.id}">On the shelf</a>`);
    expect(edit).toMatch(new RegExp(`<div class="form-end"><button type="submit">Save changes</button><a href="/items/${owned.id}" class="btn btn-quiet">Cancel</a></div>`));
    expect(edit).toContain('<label id="rating">');
    // adding has nothing to go back to
    expect(await html('/add', cookie)).not.toContain('class="form-end"');
  });
});

describe('a shelf’s table', () => {
  it('sorts from its Title, Completed and Rating headers, keeps the filters, and says which way', async () => {
    const { books } = await twoShelves();
    const cookie = await sessionCookie('member');
    const page = await html(`/libraries/${books.id}?owned=1`, cookie);
    expect(page).toContain(`<a href="/libraries/${books.id}?owned=1&amp;sort=title" class="th-sort">Title</a><span class="th-plain">Title</span>`);
    expect(page).toContain(`<a href="/libraries/${books.id}?owned=1&amp;sort=rating" class="th-sort">Rating</a>`);
    expect(page).not.toContain('aria-sort');
    const sorted = await html(`/libraries/${books.id}?owned=1&sort=title`, cookie);
    expect(sorted).toContain('<th class="col-title" aria-sort="ascending">');
    // pressed again, the shelf's own order
    expect(sorted).toContain(`<a href="/libraries/${books.id}?owned=1" class="th-sort">Title</a>`);
    // a status opens the shelf filtered to it
    expect(page).toContain(`<a class="pill" href="/libraries/${books.id}?status=not_started">Not started</a>`);
    // Search has no order of its own to change
    expect(await html('/search?q=shelf', cookie)).not.toContain('th-sort');
  });
});

describe('Recommended', () => {
  it('says what is missing when the library has a key and no name yet, as the menu that links it promises', async () => {
    const keys = await makeKeys();
    const keyed = instanceA({ ...env, FEDERATION_PRIVATE_KEY: keys.secret });
    const member = await keyed.get('/recommendations', await sessionCookie('member'));
    expect(member.status).toBe(200);
    const text = await member.text();
    expect(text).toContain('Connections aren’t set up on this library yet.');
    expect(text).not.toContain('href="/connections"'); // an admin's page to open
    expect(await (await keyed.get('/recommendations', await sessionCookie('admin'))).text()).toContain('<a href="/connections">Connections</a>');
    // without a key there is no such page, as before
    expect((await plain.get('/recommendations', await sessionCookie('member'))).status).toBe(404);
  });
});

describe('a share page', () => {
  it('gains none of it: no link into the app from a status, a type, a shelf or a cover', async () => {
    const { books, owned } = await twoShelves();
    await updateItem(env.DB, owned.id, { location: 'Loft, box 3', notes: 'See https://example.org/private' });
    await createLoan(env.DB, { itemId: owned.id, borrower: 'Meera' });
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Our books', libraryId: books.id });
    for (const path of [`/share/${share.token}`, `/share/${share.token}/items/${owned.id}`]) {
      const page = await html(path);
      expect(page, path).not.toMatch(/href="\/(libraries|loans|items|creators|now)\b/);
      expect(page, path).not.toContain('example.org/private');
      expect(page, path).not.toContain('th-sort');
      expect(page, path).not.toContain('cover-link');
    }
  });
});
