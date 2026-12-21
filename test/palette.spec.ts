// The command palette (ARCH.md §16 #111): a dialog on every signed-in page, closed until public/palette.js opens it,
// holding the app's pages as this member's sidebar links them; and GET /palette, the list htmx swaps in as someone
// types — items from the full-text index, shelves, tags, creators and series, a few of each (publishers are left out). In the app
// only: behind the session, never under /share, never kept by the service worker. Its D1 cost is held in
// test/query-cost.spec.ts.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import paletteJs from '../public/palette.js?raw';
import swSource from '../public/sw.js?raw';
import { createLibrary, createUser, searchItems, setUserLocale } from '../src/db/queries';
import { createSessionToken, SESSION_COOKIE } from '../src/lib/auth';
import { paletteQuery } from '../src/views/palette';
import { as, book, html, member, type Member } from './member-helpers';

/** The palette's answer for `q`, as htmx asks for it. */
const answer = async (who: Member | null, q: string) => (await as(who, `/palette?q=${encodeURIComponent(q)}`, { htmx: true })).text();

/** Each option of an answer: where it leads and the text it shows, tags stripped. */
const options = (list: string) =>
  [...list.matchAll(/<a role="option" id="(palette-o-\d+)" aria-selected="false" tabindex="-1" href="([^"]*)" class="palette-option">(.*?)<\/a>/g)].map((m) => ({
    id: m[1]!,
    href: m[2]!,
    text: m[3]!.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
  }));

const dialogOf = (page: string) => page.slice(page.indexOf('<dialog id="palette"'), page.indexOf('</dialog>'));

describe('the palette in the layout', () => {
  it('is a closed dialog on every signed-in page, with a labelled combobox, its listbox and a live region', async () => {
    const asha = await member('asha', 'admin');
    const page = await html(asha, '/');
    const dialog = dialogOf(page);
    expect(dialog).toContain('<dialog id="palette" class="palette" aria-label="Jump to…" data-state="closed"');
    expect(dialog).not.toMatch(/<dialog[^>]* open/); // closed as served: showModal() is palette.js's
    // htmx on the form, never on the field (ARCH.md §18); a plain submit is an ordinary search
    expect(dialog).toMatch(/<form method="get" action="\/search" role="search" class="palette-form" hx-get="\/palette" hx-trigger="input delay:200ms" hx-target="#palette-results" hx-swap="innerHTML" hx-sync="this:replace">/);
    expect(dialog).not.toMatch(/<input[^>]*hx-/);
    expect(dialog).toContain('<label for="palette-input" class="sr-only">Jump to an item, shelf, tag, creator, series or page</label>');
    expect(dialog).toMatch(/<input id="palette-input"[^>]*role="combobox" aria-expanded="true" aria-controls="palette-list" aria-autocomplete="list"/);
    expect(dialog).toContain('<div role="listbox" id="palette-list" class="palette-list" aria-label="Results" data-q=""');
    expect(dialog).toContain('<output id="palette-status" class="palette-status" aria-live="polite"></output>');
    expect(page).toContain('<script src="/palette.js" defer=""></script>');
  });

  it('is opened by a visible control that is a plain link to Search without script: in the sidebar and in the phone’s bar', async () => {
    const asha = await member('asha', 'admin');
    const page = await html(asha, '/');
    const sidebar = page.slice(page.indexOf('<aside class="sidebar"'), page.indexOf('</aside>'));
    expect(sidebar).toMatch(/<a href="\/search" class="palette-open" data-palette-open="">.*<span>Jump to…<\/span>/s);
    const bar = page.slice(page.indexOf('<header class="mobile-bar">'), page.indexOf('</header>'));
    expect(bar).toContain('<a href="/search" class="mobile-action" aria-label="Jump to…" data-palette-open="">');
  });

  it('lists the app’s pages as the sidebar links them: an admin’s for an admin, a member’s for a member, no shelf', async () => {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    await createLibrary(env.DB, 'Fiction');
    const admin = options(dialogOf(await html(asha, '/')));
    const plain = options(dialogOf(await html(ravi, '/')));
    const hrefs = (list: typeof admin) => list.map((o) => o.href);
    expect(hrefs(admin).slice(0, 4)).toEqual(['/', '/now', '/add', '/search']); // the pinned links first, in their order
    for (const href of ['/tags', '/series', '/creators', '/publishers', '/wants', '/year-in-review', '/loans', '/import', '/account']) {
      expect(hrefs(admin), href).toContain(href);
      expect(hrefs(plain), href).toContain(href);
    }
    for (const href of ['/shares', '/settings/users', '/trash']) {
      expect(hrefs(admin), href).toContain(href);
      expect(hrefs(plain), href).not.toContain(href);
    }
    // every page the sidebar's own nav links, and nothing else: one list, not two
    const page = await html(asha, '/');
    const nav = page.slice(page.indexOf('<nav class="nav"'), page.indexOf('</nav>'));
    const linked = [...nav.matchAll(/<a href="([^"]+)" class="nav-link/g)].map((m) => m[1]!).filter((h) => !h.startsWith('/libraries/'));
    expect(hrefs(admin)).toEqual(linked);
    expect(admin.find((o) => o.href === '/loans')!.text).toBe('Loans Lending'); // its section beside it
    expect(admin.some((o) => o.href.startsWith('/libraries/'))).toBe(false);
  });

  it('is absent where there is nobody signed in, and for a temporary password, which could reach nothing it lists', async () => {
    await member('asha', 'admin');
    const login = await html(null, '/login');
    expect(login).not.toContain('palette');
    const temp = await createUser(env.DB, { username: 'temp', passwordHash: 'pbkdf2$1$x$y', role: 'member', mustChangePassword: true });
    const cookie = `${SESSION_COOKIE}=${await createSessionToken(env.SESSION_SECRET, temp, Math.floor(Date.now() / 1000))}`;
    const who: Member = { id: temp.id, name: 'temp', cookie, admin: false, sessionKey: temp.sessionKey };
    const account = await as(who, '/account');
    expect(account.status).toBe(200);
    const page = await account.text();
    expect(page).not.toContain('id="palette"');
    expect(page).not.toContain('data-palette-open');
    expect(page).not.toContain('/palette.js');
    // and the route itself is refused to it, as every page but Account is
    const refused = await as(who, '/palette?q=dune', { htmx: true });
    expect(refused.status).toBe(403);
    expect(refused.headers.get('HX-Redirect')).toBe('/account');
    expect(await refused.text()).not.toContain('palette-option');
  });
});

describe('GET /palette', () => {
  /** A household with something of every kind to find. */
  async function household() {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const fiction = await createLibrary(env.DB, 'Fiction');
    const dune = await book(asha, { libraryId: fiction.id, title: 'Dune', creators: 'Frank Herbert', publisher: 'Dune Press' });
    const messiah = await book(asha, { libraryId: fiction.id, title: 'Dune Messiah', creators: 'Herbert, Frank', publisher: 'dune press' });
    const games = await createLibrary(env.DB, 'Dune games');
    const game = await book(asha, { libraryId: games.id, mediaType: 'boardgame', title: 'Dune: Imperium', creators: 'Paul Dennen' });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO tags (name) VALUES ('dune-saga'), ('dune-unused')"),
      env.DB.prepare("INSERT INTO item_tags (item_id, tag_id) SELECT ?1, id FROM tags WHERE name = 'dune-saga'").bind(dune.id),
      env.DB.prepare("INSERT INTO series (name, key) VALUES ('Dune Chronicles', 'dune chronicles'), ('Dune Leftovers', 'dune leftovers')"),
      env.DB.prepare("UPDATE items SET series_id = (SELECT id FROM series WHERE key = 'dune chronicles'), series_number = 1 WHERE id = ?1").bind(dune.id),
    ]);
    return { asha, ravi, fiction, games, dune, messiah, game };
  }

  it('answers nothing typed with the pages alone', async () => {
    const { asha } = await household();
    const list = await answer(asha, '');
    expect(list).toMatch(/^<div role="listbox" id="palette-list"/); // the listbox and nothing around it
    const found = options(list);
    expect(found.map((o) => o.href).slice(0, 4)).toEqual(['/', '/now', '/add', '/search']);
    expect(found.some((o) => /^\/(items|libraries|series\/\d|tags\/|creators\/|publishers\/)/.test(o.href))).toBe(false);
    expect(list).toContain(`data-status="${found.length} results"`);
    // one letter is still only pages: it would rank most of the catalogue
    const one = options(await answer(asha, 'd'));
    expect(one.some((o) => o.href.startsWith('/items/'))).toBe(false);
    expect(one.at(-1)).toEqual({ id: expect.any(String), href: '/search?q=d', text: 'Search the catalog for “d”' });
  });

  it('finds items, shelves, tags, creators and series, each linked to its page, then the search page — and no publisher', async () => {
    const { asha, fiction, games, dune, messiah, game } = await household();
    const list = await answer(asha, 'dune');
    const found = options(list);
    // items as a listing shows them — title, creators, the kind, the shelf — best first, as the search page ranks them
    const items = found.filter((o) => o.href.startsWith('/items/'));
    expect(items.map((o) => o.href)).toEqual((await searchItems(env.DB, 'dune')).map((i) => `/items/${i.id}`));
    expect(items).toContainEqual({ id: expect.any(String), href: `/items/${dune.id}`, text: 'Dune Frank Herbert Book · Fiction' });
    expect(items).toContainEqual({ id: expect.any(String), href: `/items/${messiah.id}`, text: 'Dune Messiah Herbert, Frank Book · Fiction' });
    expect(items).toContainEqual({ id: expect.any(String), href: `/items/${game.id}`, text: 'Dune: Imperium Paul Dennen Board game · Dune games' });
    expect(list).toContain('<span class="palette-icon" aria-hidden="true"><span class="glyph glyph-book" aria-hidden="true"></span></span>'); // the icon is for the eye; the kind is in words
    expect(list).not.toContain('<img'); // no covers
    const hrefs = found.map((o) => o.href);
    expect(hrefs).toContain(`/libraries/${games.id}`);
    expect(hrefs).not.toContain(`/libraries/${fiction.id}`);
    expect(hrefs).toContain('/tags/dune-saga');
    expect(hrefs).not.toContain('/tags/dune-unused'); // a tag nothing carries has no page
    // publishers are not matched: that would read every item on every pause in typing (§16 #68, #111)
    expect(hrefs.filter((h) => h.startsWith('/publishers/'))).toEqual([]);
    const series = hrefs.filter((h) => h.startsWith('/series/'));
    expect(series).toHaveLength(1); // a series with no volume isn't offered
    expect(found.find((o) => o.href === series[0])!.text).toBe('Dune Chronicles');
    // the last option, always: the search page for what was typed
    expect(found.at(-1)).toMatchObject({ href: '/search?q=dune', text: 'Search the catalog for “dune”' });
    // ids in order, for aria-activedescendant; the count said in the live region; the query the list answers
    expect(found.map((o) => o.id)).toEqual(found.map((_, i) => `palette-o-${i}`));
    expect(list).toContain(`data-q="dune" data-status="${found.length} results"`);
    // groups are named by their headings
    expect(list).toContain('<div role="group" class="palette-group" aria-labelledby="palette-g-items"><div class="eyebrow palette-heading" id="palette-g-items">Items</div>');
    // every link it offers is a page that exists
    for (const o of found) expect((await as(asha, o.href)).status, o.href).toBe(200);
  });

  it('finds a creator by any of their names, once, however the items write them', async () => {
    const { asha } = await household();
    const found = options(await answer(asha, 'herb'));
    expect(found.filter((o) => o.href.startsWith('/creators/'))).toEqual([{ id: expect.any(String), href: '/creators/Frank%20Herbert', text: 'Frank Herbert' }]);
    const both = options(await answer(asha, 'frank herbert'));
    expect(both.filter((o) => o.href.startsWith('/creators/')).map((o) => o.text)).toEqual(['Frank Herbert']);
    // a word of the title is not a creator
    expect(options(await answer(asha, 'messiah')).some((o) => o.href.startsWith('/creators/'))).toBe(false);
  });

  it('matches the app’s pages by name, only those the member is shown', async () => {
    const { asha, ravi } = await household();
    expect(options(await answer(asha, 'MEMB')).map((o) => o.href)).toContain('/settings/users');
    expect(options(await answer(ravi, 'memb')).map((o) => o.href)).not.toContain('/settings/users');
    expect(options(await answer(ravi, 'trash')).map((o) => o.href)).toEqual(['/search?q=trash']);
    expect(options(await answer(ravi, 'year')).map((o) => o.href)).toContain('/year-in-review');
  });

  it('shows a few of each kind, not all of them', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Books');
    await env.DB.batch([
      env.DB
        .prepare(
          `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 30)
           INSERT INTO items (library_id, media_type, title, creators, publisher, details)
           SELECT ?1, 'book', 'Saga ' || i, 'Saga Writer ' || i, 'Saga House ' || i, '{}' FROM n`,
        )
        .bind(shelf.id),
      env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10) INSERT INTO libraries (name) SELECT 'Saga shelf ' || i FROM n`),
      env.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10) INSERT INTO tags (name) SELECT 'saga-' || i FROM n`),
      env.DB.prepare("INSERT INTO item_tags (item_id, tag_id) SELECT (SELECT min(id) FROM items), id FROM tags"),
    ]);
    const hrefs = options(await answer(asha, 'saga')).map((o) => o.href);
    const count = (prefix: string) => hrefs.filter((h) => h.startsWith(prefix)).length;
    expect(count('/items/')).toBe(6);
    expect(count('/libraries/')).toBe(4);
    expect(count('/tags/')).toBe(4);
    expect(count('/creators/')).toBe(4);
    expect(count('/publishers/')).toBe(0);
  });

  it('renders everything from data as text: a title, a shelf, a tag and the query itself', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Zebra <img src=x onerror=alert(1)>');
    await book(asha, { libraryId: shelf.id, title: 'Zebra <script>alert(1)</script>', creators: 'Zebra "Q" <b>Bold</b>', publisher: 'Zebra <i>House</i>' });
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO tags (name) VALUES ('zebra<svg/onload=alert(1)>')`),
      env.DB.prepare('INSERT INTO item_tags (item_id, tag_id) SELECT (SELECT max(id) FROM items), max(id) FROM tags'),
    ]);
    const list = await answer(asha, 'zebra');
    expect(options(list).length).toBeGreaterThanOrEqual(5);
    expect(list).not.toMatch(/<script|<img|<svg|<b>|<i>/);
    expect(list).toContain('Zebra &lt;script&gt;alert(1)&lt;/script&gt;');
    expect(list).toContain('Zebra &lt;img src=x onerror=alert(1)&gt;');
    const typed = await answer(asha, '"><script>alert(2)</script>');
    expect(typed).not.toContain('<script');
    expect(typed).toContain('data-q="&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"');
    expect(typed).toContain('href="/search?q=%22%3E%3Cscript%3Ealert(2)%3C%2Fscript%3E"');
    // a NUL, FTS5's own syntax, a very long query: still an answer, never an error
    for (const q of ['a\u0000b', '"unterminated', 'NOT AND OR *', 'x'.repeat(5000), 'tag:', '%_%']) {
      expect((await as(asha, `/palette?q=${encodeURIComponent(q)}`, { htmx: true })).status, q).toBe(200);
    }
    expect(await answer(asha, 'y'.repeat(500))).toContain(`data-q="${'y'.repeat(100)}"`); // cut to the field's maxlength
  });

  it('finds an item by its location or a note, as Search does, and shows neither', async () => {
    const asha = await member('asha', 'admin');
    await book(asha, { title: 'Quiet Book', location: 'Loft crate seven', notes: 'gift from grandmother' });
    for (const q of ['loft', 'grandmother']) {
      const list = await answer(asha, q);
      expect(options(list).map((o) => o.text), q).toContain('Quiet Book Book · Household shelf');
      expect(list).not.toMatch(/crate seven|gift from/);
    }
  });

  it('speaks the member’s language, and leaves the data as it is', async () => {
    const { asha } = await household();
    await setUserLocale(env.DB, asha.id, 'hi');
    const list = await answer(asha, 'dune');
    expect(list).toContain('aria-label="परिणाम"');
    expect(list).toContain('सूची में “dune” खोजें');
    expect(list).toContain('<span class="palette-title">Dune</span>');
    expect(dialogOf(await html(asha, '/'))).toContain('aria-label="यहाँ जाएँ…"');
  });

  it('asked for as a page, is the search page for the same words', async () => {
    const { asha } = await household();
    const res = await as(asha, '/palette?q=le%20guin');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/search?q=le%20guin');
    expect((await as(asha, '/palette')).headers.get('location')).toBe('/search');
  });

  it('cuts a long query between characters, never through one: half an emoji would be a 500', async () => {
    const { asha } = await household();
    // 101 UTF-16 units: a cut at 100 units keeps half the emoji, which encodeURIComponent refuses
    const q = `${'a'.repeat(99)}🙂`;
    const res = await as(asha, `/palette?q=${encodeURIComponent(q)}`, { htmx: true });
    expect(res.status).toBe(200);
    expect(options(await res.text()).at(-1)!.href).toBe(`/search?q=${encodeURIComponent(q)}`); // 100 characters: whole
    const longer = await as(asha, `/palette?q=${encodeURIComponent(`${'a'.repeat(100)}🙂`)}`, { htmx: true });
    expect(options(await longer.text()).at(-1)!.href).toBe(`/search?q=${'a'.repeat(100)}`);
    const page = await as(asha, `/palette?q=${encodeURIComponent(q)}`);
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe(`/search?q=${encodeURIComponent(q)}`);
    expect(paletteQuery('ab\ud83d')).toBe('ab'); // half a pair that arrives alone is dropped
    expect(paletteQuery('  é🙂  ')).toBe('é🙂');
  });

  it('finds a shelf or a series whose name has a capital outside ASCII, however it is typed', async () => {
    const { asha } = await household();
    const shelf = await createLibrary(env.DB, 'Österreich Élan');
    const volume = await book(asha, { libraryId: shelf.id, title: 'Volume one' });
    await env.DB.batch([
      env.DB.prepare("INSERT INTO series (name, key) VALUES ('Ökonomie', 'ökonomie'), ('Ödland', 'ödland')"),
      env.DB.prepare("UPDATE items SET series_id = (SELECT id FROM series WHERE key = 'ökonomie') WHERE id = ?1").bind(volume.id),
    ]);
    for (const q of ['Österreich', 'österreich', 'ÖSTERREICH', 'Élan', 'élan', 'sterreich']) {
      expect(options(await answer(asha, q)).map((o) => o.href), q).toContain(`/libraries/${shelf.id}`);
    }
    for (const q of ['Ökonomie', 'ökonomie', 'ÖKO']) {
      const found = options(await answer(asha, q)).filter((o) => o.href.startsWith('/series/'));
      expect(found.map((o) => o.text), q).toEqual(['Ökonomie']);
    }
    expect(options(await answer(asha, 'ödland')).some((o) => o.href.startsWith('/series/'))).toBe(false); // no item in it: not offered
    // the earliest match first, then by name
    await createLibrary(env.DB, 'Dune élan');
    expect(options(await answer(asha, 'élan')).filter((o) => o.href.startsWith('/libraries/')).map((o) => o.text)).toEqual(['Dune élan', 'Österreich Élan']);
  });
});

describe('the palette stays in the app', () => {
  it('is behind the session: signed out it answers nothing, and what it answers is never kept by the browser', async () => {
    const asha = await member('asha', 'admin');
    await book(asha, { title: 'Dune' });
    const out = await as(null, '/palette?q=dune', { htmx: true });
    expect(out.status).toBe(401);
    expect(out.headers.get('HX-Redirect')).toBe('/login');
    expect(await out.text()).not.toContain('Dune');
    const page = await as(null, '/palette?q=dune');
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/login');
    const signedIn = await as(asha, '/palette?q=dune', { htmx: true });
    expect(signedIn.status).toBe(200);
    expect(signedIn.headers.get('cache-control')).toBe('no-store');
  });

  it('is not a share page’s: nothing under /share answers for it, and a share page carries no palette', async () => {
    const asha = await member('asha', 'admin');
    const shelf = await createLibrary(env.DB, 'Public shelf');
    await book(asha, { libraryId: shelf.id, title: 'Dune', location: 'Loft crate seven' });
    const token = '0123456789abcdef0123456789abcdef';
    await env.DB.prepare("INSERT INTO shares (token, name, library_id, sort) VALUES (?1, 'All', ?2, 'added')").bind(token, shelf.id).run();
    for (const path of ['/share/palette?q=dune', `/share/${token}/palette?q=dune`, `/share/${token}/palette?q=loft`]) {
      for (const who of [null, asha]) {
        const res = await as(who, path, { htmx: true });
        expect(res.status, path).toBe(404);
        expect(await res.text(), path).not.toMatch(/palette-option|Loft crate/);
      }
    }
    const share = await as(null, `/share/${token}`);
    expect(share.status).toBe(200);
    const body = await share.text();
    expect(body).toContain('Dune');
    expect(body).not.toMatch(/palette|Loft crate/);
  });

  it('is kept out of the service worker’s store: its script is a static file there, its answers are not', () => {
    const listed = JSON.parse(swSource.slice(swSource.indexOf('const STATIC = [') + 'const STATIC = '.length, swSource.indexOf('];') + 1).replace(/'/g, '"').replace(/,\s*\]/, ']')) as string[];
    expect(listed).toContain('/palette.js');
    expect(listed).not.toContain('/palette');
    expect(listed.every((p) => !p.includes('?'))).toBe(true);
  });
});

describe('public/palette.js', () => {
  it('is served as a script', async () => {
    const res = await env.ASSETS.fetch('http://nalanda.test/palette.js');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/javascript/);
  });

  it('never writes a string as markup, keeps "/" out of fields, and holds its state in one mirrored variable', () => {
    expect(paletteJs).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
    // the single-character shortcut: not while typing, not with it switched off
    expect(paletteJs).toContain("e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isOpen() && !typing(e.target) && slashOn()");
    expect(paletteJs).toContain(`el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')`);
    expect(paletteJs).toContain('dialog.showModal()');
    // one variable, mirrored (§16 #105)
    expect(paletteJs.match(/^\s*let /gm)).toHaveLength(1);
    expect(paletteJs).toContain('dialog.dataset.state = next.is;');
  });
});
