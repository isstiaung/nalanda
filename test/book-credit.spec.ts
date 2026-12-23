// Google Books' branding guidelines want attribution to Google and a prominent link to the book's Google Books page
// wherever its book information shows, and the "powered by Google" logo beside search results; Open Library asks for
// nothing and appreciates a link (ARCH.md §16 #134). These pin where the credit appears — a book's page, a shared
// book's page, a share's footer, the Add page's book results — where it doesn't, what its links are built from, and
// that Apple's artwork, licensed only to promote its store, is never asked for or kept.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createItem, createLibrary, createShare } from '../src/db/queries';
import type { NewItem } from '../src/db/schema';
import { fetchCover, isAppleUrl } from '../src/lib/covers';
import { newShareToken } from '../src/lib/share';
import { bookCredit, googleBooksId, googleResultLink } from '../src/views/attribution';
import { activateFetchMock, assertNoPendingInterceptors, intercept, json } from './fetch-mock';
import { instanceA, sessionCookie } from './federation-helpers';

const app = instanceA(env);
const LOGO = '<img src="/google/poweredby.png" alt="Powered by Google" width="62" height="30"/>';

async function shelfWith(...items: Array<Partial<NewItem>>) {
  const shelf = await createLibrary(env.DB, 'Front room');
  const made = [];
  for (const [i, item] of items.entries()) {
    made.push(await createItem(env.DB, { libraryId: shelf.id, title: `Thing ${i}`, mediaType: 'book', copies: 1, ...item }));
  }
  const share = await createShare(env.DB, { token: newShareToken(), name: 'Our shelf', libraryId: shelf.id });
  return { items: made, token: share.token };
}

describe('where a book’s credit links', () => {
  const book = { mediaType: 'book' as const, title: 'Dune & after', description: 'Sand.', coverKey: null };

  it('links the volume by its id, else the book by ISBN, else a search for its title', () => {
    expect(bookCredit(book, { google_books_id: 'B1hSG45JCX4C' }, '9780441172719')).toEqual({
      google: 'https://books.google.com/books?id=B1hSG45JCX4C',
      openLibrary: 'https://openlibrary.org/isbn/9780441172719',
    });
    expect(bookCredit(book, {}, '978-0-441-17271-9')?.google).toBe('https://books.google.com/books?vid=ISBN9780441172719');
    expect(bookCredit(book, {}, '044117271x')?.google).toBe('https://books.google.com/books?vid=ISBN044117271X');
    expect(bookCredit(book, {})).toEqual({ google: 'https://books.google.com/books?q=Dune%20%26%20after', openLibrary: 'https://openlibrary.org/' });
  });

  it('never builds a link from an id or an ISBN that isn’t one', () => {
    for (const id of ['x"><script>', 'a/b', '', 7, null, 'a'.repeat(41)]) {
      expect(googleBooksId({ google_books_id: id }), String(id)).toBeNull();
      expect(bookCredit(book, { google_books_id: id }, 'javascript:1')?.google).toBe('https://books.google.com/books?q=Dune%20%26%20after');
    }
  });

  it('owes nothing for what isn’t a book, or a book with neither a cover, a description nor a volume id', () => {
    expect(bookCredit({ ...book, mediaType: 'boardgame' }, { google_books_id: 'B1hSG45JCX4C' })).toBeNull();
    expect(bookCredit({ ...book, description: '  ', coverKey: null }, {})).toBeNull();
    expect(bookCredit({ ...book, description: null, coverKey: 'k' }, {})).not.toBeNull();
    expect(bookCredit({ ...book, description: null }, { google_books_id: 'B1hSG45JCX4C' })).not.toBeNull();
  });

  it('gives a search result a link only when Google Books answered for it', () => {
    const candidate = { title: 'Dune', details: { google_books_id: 'B1hSG45JCX4C' }, isbn13: '9780441172719' };
    expect(googleResultLink({ ...candidate, provider: 'openlibrary+googlebooks' })).toBe('https://books.google.com/books?id=B1hSG45JCX4C');
    expect(googleResultLink({ ...candidate, provider: 'googlebooks', details: {} })).toBe('https://books.google.com/books?vid=ISBN9780441172719');
    expect(googleResultLink({ ...candidate, provider: 'openlibrary' })).toBeNull();
    expect(googleResultLink({ ...candidate, provider: 'discogs' })).toBeNull();
  });
});

describe('the credit on pages', () => {
  it('a signed-in book’s page credits both sources, linked by its ISBN; a game’s and a bare book’s do not', async () => {
    const cookie = await sessionCookie('admin');
    const { items } = await shelfWith(
      { description: 'Sand.', isbn13: '9780441172719' },
      { mediaType: 'boardgame', description: 'Tiles.' },
      { title: 'Bare' },
    );
    const page = await (await app.get(`/items/${items[0]!.id}`, cookie)).text();
    expect(page).toContain(
      '<p class="book-credit">Book details: <a href="https://openlibrary.org/isbn/9780441172719" rel="noreferrer">Open Library</a> · ' +
        '<a href="https://books.google.com/books?vid=ISBN9780441172719" rel="noreferrer">Google Books</a></p>',
    );
    // words there, never Google's logo beside another provider's
    expect(page).not.toContain('/google/');
    for (const other of [items[1]!, items[2]!]) {
      const html = await (await app.get(`/items/${other.id}`, cookie)).text();
      expect(html).not.toContain('book-credit');
      expect(html).not.toContain('books.google.com');
    }
  });

  it('a shared book’s page links the volume or a title search — never the ISBN, which a share page doesn’t publish', async () => {
    const { token, items } = await shelfWith(
      { description: 'Sand.', isbn13: '9780441172719' },
      { description: 'Spice.', isbn13: '9780441172696', details: JSON.stringify({ google_books_id: 'B1hSG45JCX4C' }) },
      { mediaType: 'boardgame', description: 'Tiles.' },
    );
    const plain = await (await app.get(`/share/${token}/items/${items[0]!.id}`)).text();
    const footer = plain.slice(plain.indexOf('<footer class="share-footer">'));
    expect(footer).toContain('<a href="https://openlibrary.org/" rel="noreferrer">Open Library</a>');
    expect(footer).toContain('<a href="https://books.google.com/books?q=Thing%200" rel="noreferrer">Google Books</a>');
    expect(plain).not.toContain('9780441172719');

    const known = await (await app.get(`/share/${token}/items/${items[1]!.id}`)).text();
    expect(known).toContain('<a href="https://books.google.com/books?id=B1hSG45JCX4C" rel="noreferrer">Google Books</a>');
    expect(known).not.toContain('9780441172696');

    const game = await (await app.get(`/share/${token}/items/${items[2]!.id}`)).text();
    expect(game).not.toContain('book-credit');
  });

  it('a share’s listing credits both sources once, in its footer, only when it lists a credited book', async () => {
    const withBooks = await shelfWith({ description: 'Sand.' }, { description: 'Spice.' }, { mediaType: 'boardgame' });
    const html = await (await app.get(`/share/${withBooks.token}`)).text();
    expect(html.split('class="book-credit"').length - 1).toBe(1);
    const footer = html.slice(html.indexOf('<footer class="share-footer">'));
    expect(footer).toContain('<a href="https://books.google.com/" rel="noreferrer">Google Books</a>');
    expect(footer).toContain('<a href="https://openlibrary.org/" rel="noreferrer">Open Library</a>');
    expect(html).not.toContain('/google/');

    const without = await shelfWith({ mediaType: 'vinyl', description: 'Loud.' }, { title: 'Bare' });
    expect(await (await app.get(`/share/${without.token}`)).text()).not.toContain('book-credit');
  });
});

describe('Powered by Google, beside the Add page’s book results', () => {
  beforeEach(() => activateFetchMock());
  afterEach(() => assertNoPendingInterceptors());

  // Google Books is asked when a barcode is looked up (and by the backfill); a name search asks Open Library alone
  const ISBN = '9780441172719';
  const ol = (found: boolean) =>
    intercept('https://openlibrary.org', (p) => p.startsWith(`/search.json?q=isbn%3A${ISBN}&`), json({ docs: found ? [{ key: '/works/OL1W', title: 'Dune', author_name: ['Frank Herbert'] }] : [] }));
  const google = (id: string | null) =>
    intercept(
      'https://www.googleapis.com',
      (p) => p.startsWith(`/books/v1/volumes?q=isbn%3A${ISBN}&`),
      json(id === null ? {} : { items: [{ id, volumeInfo: { title: 'Dune', description: 'Sand.', industryIdentifiers: [{ type: 'ISBN_13', identifier: ISBN }] } }] }),
    );

  it('shows Google’s logo and the result’s link to its Google Books page, and keeps the volume id with the result', async () => {
    const cookie = await sessionCookie('admin');
    for (const olFound of [true, false]) {
      ol(olFound);
      google('B1hSG45JCX4C');
      const html = await (await app.get(`/add/results?barcode=${ISBN}`, cookie)).text();
      expect(html).toContain(`<p class="google-attribution"><a href="https://books.google.com/" class="google-credit" rel="noreferrer" title="Book data from Google Books">${LOGO}</a></p>`);
      expect(html).toContain('<a href="https://books.google.com/books?id=B1hSG45JCX4C" class="google-link" rel="noreferrer">This book on Google Books</a>');
      expect(html).toContain('{&quot;google_books_id&quot;:&quot;B1hSG45JCX4C&quot;}');
      expect(html).not.toContain('/bgg/');
    }
  });

  it('shows neither when only Open Library answered, and drops an id that isn’t one', async () => {
    const cookie = await sessionCookie('admin');
    ol(true);
    google(null);
    const none = await (await app.get(`/add/results?barcode=${ISBN}`, cookie)).text();
    expect(none).toContain('Dune');
    expect(none).not.toContain('/google/');
    expect(none).not.toContain('books.google.com/books');

    ol(false);
    google('"><img src=x>');
    const odd = await (await app.get(`/add/results?barcode=${ISBN}`, cookie)).text();
    expect(odd).not.toContain('google_books_id');
    expect(odd).toContain(`<a href="https://books.google.com/books?vid=ISBN${ISBN}" class="google-link"`);
  });
});

describe('Apple’s artwork is never kept', () => {
  beforeEach(() => activateFetchMock());
  afterEach(() => assertNoPendingInterceptors());

  it('knows an Apple host by its name, and never by a look-alike', () => {
    for (const url of ['https://is1-ssl.mzstatic.com/image/a.jpg', 'https://itunes.apple.com/lookup?isbn=1', 'https://MZSTATIC.com./x', 'http://books.apple.com/x.png']) {
      expect(isAppleUrl(url), url).toBe(true);
    }
    for (const url of ['https://mzstatic.com.example/x.jpg', 'https://notapple.com/x.jpg', 'https://example.com/mzstatic.com/x.jpg', 'not a url', '', null, undefined]) {
      expect(isAppleUrl(url), String(url)).toBe(false);
    }
  });

  it('fetches no cover from one — no request leaves', async () => {
    // no interceptor is registered: a request to Apple would fail the test as an unmocked fetch
    expect(await fetchCover('https://is1-ssl.mzstatic.com/image/thumb/a/600x600bb.jpg')).toBeNull();
    expect(await fetchCover('https://itunes.apple.com/x.jpg')).toBeNull();
  });

  it('refuses one typed in as a book’s cover, with the reason', async () => {
    const cookie = await sessionCookie('admin');
    const shelf = await createLibrary(env.DB, 'Front room');
    const res = await app.postForm(
      '/items',
      { libraryId: String(shelf.id), title: 'Dune', mediaType: 'book', coverUrl: 'https://is1-ssl.mzstatic.com/image/a.jpg' },
      cookie,
    );
    expect(await res.text()).toContain('Apple’s images can’t be kept as a cover');
  });
});
