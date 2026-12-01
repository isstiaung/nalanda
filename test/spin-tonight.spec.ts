// "What should we spin tonight?" (ARCH.md §16 #107): format, tag, decade and "not played lately" filter the household's
// records — the ones here, in the collection and not all out on loan — in SQL over what the catalogue already holds;
// what fits comes in random order, and "Pick one for us" draws one. In the app only, one D1 call for the results, and
// never a request to Discogs. The game picker it twins (#60) keeps its own spec, unchanged.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary, createShare, logPlay, recordsForTonight, setItemTags } from '../src/db/queries';
import type { Item, NewItem } from '../src/db/schema';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import { newShareToken } from '../src/lib/share';
import { parseSpinFilters, spinFilterParams, type SpinFilters } from '../src/lib/spin';
import { describeSpin } from '../src/routes/spin';
import app from '../src/index';
import { as, html, member, type Member } from './member-helpers';

const ANY: SpinFilters = { format: null, tag: null, decade: null, rest: null };
const f = (over: Partial<SpinFilters>): SpinFilters => ({ ...ANY, ...over });

const today = new Date().toISOString().slice(0, 10);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

let shelf: number | null = null;
async function record(by: Member, title: string, values: Partial<NewItem> = {}, tags: string[] = []): Promise<Item> {
  shelf ??= (await createLibrary(env.DB, 'Records')).id;
  const item = await createItem(env.DB, { libraryId: shelf, mediaType: 'vinyl', title, details: '{}', addedBy: by.id, ...values });
  if (tags.length) await setItemTags(env.DB, item.id, tags);
  return item;
}

/**
 * The household's records: LPs from three decades, a single, a CD, one with no format or year at all, and four things
 * that can't go on tonight — lent, not owned, a book, and a board game.
 */
async function household() {
  shelf = null;
  const asha = await member('asha', 'admin');
  const r = {
    blue: await record(asha, 'Kind of Blue', { formats: 'lp', published: '1959', creators: 'Miles Davis' }, ['jazz']),
    rumours: await record(asha, 'Rumours', { formats: 'lp', published: '1977-02-04' }, ['rock']),
    low: await record(asha, 'Low', { formats: 'lp,cd', published: '1977' }, ['rock', 'ambient']),
    single: await record(asha, 'Atmosphere', { formats: '7in', published: '1980' }, ['post-punk']),
    cd: await record(asha, 'Kid A', { formats: 'cd', published: '2000' }, ['rock']),
    bare: await record(asha, 'A white label', {}),
    twoCopies: await record(asha, 'Blue Train', { formats: 'lp', published: '1958', copies: 2 }, ['jazz']),
    // not here tonight
    lent: await record(asha, 'Lent to Ravi', { formats: 'lp', published: '1977' }, ['rock']),
    notOwned: await record(asha, 'Heard at a friend’s', { formats: 'lp', published: '1977', copies: 0 }, ['rock']),
    book: await record(asha, 'A book about records', { mediaType: 'book', published: '1977' }, ['rock']),
    game: await record(asha, 'A game about records', { mediaType: 'boardgame', published: '1977' }, ['rock']),
  };
  await env.DB.prepare('INSERT INTO loans (item_id, borrower, loaned_on) VALUES (?1, \'Ravi\', ?3), (?2, \'Meera\', ?3)')
    .bind(r.lent.id, r.twoCopies.id, daysAgo(20))
    .run();
  return { asha, r };
}

const titles = (list: Array<{ title: string }>) => list.map((x) => x.title).sort();
const fits = async (filters: SpinFilters) => recordsForTonight(env.DB, filters, today, { limit: 60 });

// ---------- the filters ----------

describe('the filters', () => {
  it('with none set, lists every record that is here — none of the lent, the not owned, or anything not a record', async () => {
    const { r } = await household();
    const all = await fits(ANY);
    expect(titles(all.records)).toEqual(titles([r.blue, r.rumours, r.low, r.single, r.cd, r.bare, r.twoCopies]));
    expect(all.total).toBe(7);
    expect(all.choices).toBeNull();
  });

  it('format: a record held in that form, one code never matching inside another', async () => {
    const { r } = await household();
    expect(titles((await fits(f({ format: 'lp' }))).records)).toEqual(titles([r.blue, r.rumours, r.low, r.twoCopies]));
    expect(titles((await fits(f({ format: 'cd' }))).records)).toEqual(titles([r.low, r.cd]));
    expect(titles((await fits(f({ format: '7in' }))).records)).toEqual([r.single.title]);
    expect((await fits(f({ format: '10in' }))).total).toBe(0);
  });

  it('tag: the records carrying it, and only the ones here', async () => {
    const { r } = await household();
    expect(titles((await fits(f({ tag: 'rock' }))).records)).toEqual(titles([r.rumours, r.low, r.cd]));
    expect(titles((await fits(f({ tag: 'jazz' }))).records)).toEqual(titles([r.blue, r.twoCopies]));
    expect((await fits(f({ tag: 'no such tag' }))).total).toBe(0);
  });

  it('decade: from the first four digits of the published date; a record with no year fits only when none is asked', async () => {
    const { asha, r } = await household();
    expect(titles((await fits(f({ decade: 1970 }))).records)).toEqual(titles([r.rumours, r.low]));
    expect(titles((await fits(f({ decade: 1950 }))).records)).toEqual(titles([r.blue, r.twoCopies]));
    expect(titles((await fits(f({ decade: 1980 }))).records)).toEqual([r.single.title]);
    const odd = await record(asha, 'Circa', { published: 'c. 1977' });
    expect(titles((await fits(f({ decade: 1970 }))).records)).not.toContain(odd.title);
  });

  it('not played lately: no play inside the months asked, never played included; "never" is only those', async () => {
    const { asha, r } = await household();
    await logPlay(env.DB, r.blue.id, daysAgo(10), asha.id);
    await logPlay(env.DB, r.rumours.id, daysAgo(100), asha.id);
    await logPlay(env.DB, r.low.id, daysAgo(500), asha.id);
    await logPlay(env.DB, r.low.id, daysAgo(800), asha.id);
    const rested = (await fits(f({ rest: 1 }))).records;
    expect(titles(rested)).toEqual(titles([r.rumours, r.low, r.single, r.cd, r.bare, r.twoCopies]));
    expect(titles((await fits(f({ rest: 6 }))).records)).toEqual(titles([r.low, r.single, r.cd, r.bare, r.twoCopies]));
    expect(titles((await fits(f({ rest: 24 }))).records)).toEqual(titles([r.single, r.cd, r.bare, r.twoCopies]));
    expect(titles((await fits(f({ rest: 'never' }))).records)).toEqual(titles([r.single, r.cd, r.bare, r.twoCopies]));
    // each row carries its last play, the latest of them
    expect(rested.find((x) => x.id === r.low.id)?.lastPlayed).toBe(daysAgo(500));
    expect(rested.find((x) => x.id === r.cd.id)?.lastPlayed).toBeNull();
  });

  it('not played in the last month, at a month’s end: a play 29 days ago is in it, whatever the months’ lengths', async () => {
    const asha = await member('asha', 'admin');
    shelf = null;
    // [the device's today, a play 29 days before it, the last day outside the month before it]
    const days: Array<[string, string, string]> = [
      ['2026-03-30', '2026-03-01', '2026-02-27'], // SQLite's '-1 months' made the cutoff 2 March
      ['2026-03-31', '2026-03-02', '2026-02-27'], // … 3 March
      ['2026-05-31', '2026-05-02', '2026-04-29'], // … 1 May
      ['2028-02-29', '2028-01-31', '2028-01-28'], // a leap year's last day of February
    ];
    for (const [on, recent, before] of days) {
      const lately = await record(asha, `Lately ${on}`);
      const rested = await record(asha, `Rested ${on}`);
      await logPlay(env.DB, lately.id, recent, asha.id);
      await logPlay(env.DB, rested.id, before, asha.id);
      const found = titles((await recordsForTonight(env.DB, f({ rest: 1 }), on, { limit: 60 })).records).filter((t) => t.endsWith(on));
      expect(found, on).toEqual([`Rested ${on}`]);
    }
    // twelve months before 29 February is 28 February, not 1 March: a play on that day is inside the year
    const year = await record(asha, 'A year ago to the day');
    await logPlay(env.DB, year.id, '2027-02-28', asha.id);
    expect(titles((await recordsForTonight(env.DB, f({ rest: 12 }), '2028-02-29', { limit: 60 })).records)).not.toContain(year.title);
  });

  it('combined: every filter must fit', async () => {
    const { asha, r } = await household();
    await logPlay(env.DB, r.rumours.id, daysAgo(3), asha.id);
    expect(titles((await fits(f({ format: 'lp', tag: 'rock', decade: 1970 }))).records)).toEqual(titles([r.rumours, r.low]));
    expect(titles((await fits(f({ format: 'lp', tag: 'rock', decade: 1970, rest: 1 }))).records)).toEqual([r.low.title]);
  });

  it('reads filters from the URL strictly: anything else is "any"', () => {
    expect(parseSpinFilters({ format: 'LP', tag: ' Jazz ', decade: '1970', rest: '6' })).toEqual({ format: 'lp', tag: 'jazz', decade: 1970, rest: 6 });
    expect(parseSpinFilters({ rest: 'never' })).toEqual(f({ rest: 'never' }));
    expect(parseSpinFilters({ format: 'hardcover', decade: '1975', rest: '0' })).toEqual(ANY);
    expect(parseSpinFilters({ format: '%', decade: '1970s', rest: '100', tag: 'x'.repeat(101) })).toEqual(ANY);
    expect(parseSpinFilters({ decade: "1970' OR 1=1", rest: '-3' })).toEqual(ANY);
    const set = f({ format: 'lp', tag: 'hip hop & soul', decade: 1990, rest: 'never' });
    expect(parseSpinFilters(Object.fromEntries(spinFilterParams(set)))).toEqual(set);
    expect(describeSpin(set)).toBe('on LP, tagged hip hop & soul, from the 1990s, never played');
    expect(describeSpin(f({ rest: 12 }))).toBe('not played in the last year');
  });

  it('a tag is bound, never spliced: one with quotes and wildcards matches only itself', async () => {
    const { asha, r } = await household();
    const odd = await record(asha, 'Odd one', { formats: 'lp' }, ["it's 100%_"]);
    expect(titles((await fits(f({ tag: "it's 100%_" }))).records)).toEqual([odd.title]);
    expect((await fits(f({ tag: '%' }))).total).toBe(0);
    void r;
  });
});

// ---------- the order, and the pick ----------

describe('the order and the pick', () => {
  it('shows at most the limit, in random order, and says how many there are', async () => {
    const { asha } = await household();
    for (let i = 0; i < 6; i++) await record(asha, `Filler ${i}`, { formats: 'lp' });
    const few = await recordsForTonight(env.DB, ANY, today, { limit: 5 });
    expect(few.records).toHaveLength(5);
    expect(few.total).toBe(13);
    const orders = new Set<string>();
    for (let i = 0; i < 8; i++) orders.add((await fits(ANY)).records.map((x) => x.id).join());
    expect(orders.size).toBeGreaterThan(1);
  });

  it('"Pick another" never repeats the pick just shown while another fits — and does when it’s the only one', async () => {
    const { r } = await household();
    for (let i = 0; i < 12; i++) {
      const again = await recordsForTonight(env.DB, f({ decade: 1970 }), today, { limit: 60, pick: true, notId: r.low.id });
      expect(again.records.map((x) => x.id)).toEqual([r.rumours.id]);
      expect(again.total).toBe(2);
    }
    const only = await recordsForTonight(env.DB, f({ format: '7in' }), today, { limit: 60, pick: true, notId: r.single.id });
    expect(only.records.map((x) => x.id)).toEqual([r.single.id]);
    const none = await recordsForTonight(env.DB, f({ format: 'cassette' }), today, { limit: 60, pick: true });
    expect(none).toEqual({ records: [], total: 0, choices: null });
  });

  it('shows the pick with its facts, and a "Pick another" that keeps the filters and its id', async () => {
    const { asha, r } = await household();
    await logPlay(env.DB, r.single.id, daysAgo(40), asha.id);
    const page = await html(asha, '/spin?format=7in&rest=1&pick=1');
    expect(page).toContain('Tonight’s pick');
    expect(page).toContain(`href="/items/${r.single.id}" class="read-next-title"`);
    expect(page).toContain('<span>7&quot;</span><span>1980</span>');
    expect(page).toContain('last played');
    expect(page).toContain('Picked Atmosphere, from 1 record that fit.');
    expect(page).toMatch(/<form method="get" action="\/spin" hx-get="\/spin" hx-target="#play-results"/);
    expect(page).toContain('<input type="hidden" name="format" value="7in"/>');
    expect(page).toContain('<input type="hidden" name="rest" value="1"/>');
    expect(page).toContain(`<input type="hidden" name="not" value="${r.single.id}"/>`);
    expect(page).toMatch(/<button type="submit" class="btn" id="play-again">Pick another<\/button>/);
    expect(page).toContain('<a href="/spin?format=7in&amp;rest=1">See the record that fits</a>');
  });
});

// ---------- the page ----------

describe('the page', () => {
  it('labels every control, offers only tags and decades of records that are here, and announces results', async () => {
    const { asha } = await household();
    const page = await html(asha, '/spin');
    expect(page).toContain('<h1>What should we spin tonight?</h1>');
    for (const name of ['format', 'tag', 'decade', 'rest']) expect(page).toMatch(new RegExp(`<label>[^<]+<select name="${name}">`));
    // tags of what is here, alphabetical — and the decades: 1950s, 1970s, 1980s, 2000s
    const options = (name: string) => {
      const select = page.match(new RegExp(`<select name="${name}">([\\s\\S]*?)</select>`))?.[1] ?? '';
      return [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
    };
    expect(options('tag')).toEqual(['', 'ambient', 'jazz', 'post-punk', 'rock']);
    expect(options('decade')).toEqual(['', '1950', '1970', '1980', '2000']);
    expect(options('format')).toEqual(['', 'lp', '7in', '10in', 'cd', 'cassette']);
    expect(options('rest')).toEqual(['', '1', '3', '6', '12', '24', 'never']);
    expect(page).toContain('<output id="play-status" class="play-status" aria-live="polite">7 records fit.</output>');

    const swap = await (await as(asha, '/spin?tag=jazz', { htmx: true })).text();
    expect(swap).not.toContain('<html');
    expect(swap).not.toContain('<select');
    expect(swap).toContain('<output id="play-status" hx-swap-oob="innerHTML">2 records fit tagged jazz.</output>');
    expect(swap).toContain('Kind of Blue');
    expect(swap).toContain('Miles Davis');
  });

  it('keeps what the URL asked for selected, even when no record here carries it', async () => {
    const { asha } = await household();
    const page = await html(asha, '/spin?tag=gone&decade=1920&rest=9');
    expect(page).toContain('<option value="gone" selected="">gone</option>');
    expect(page).toContain('<option value="1920" selected="">1920s</option>');
    expect(page).toContain('<option value="9" selected="">Not in the last 9 months</option>');
    expect(page).toContain('No record fits tagged gone, from the 1920s, not played in the last 9 months.');
    expect(page).toContain('No record fits — try another format');
  });

  it('says so when there are no records at all, and escapes a tag from the URL', async () => {
    const asha = await member('asha', 'admin');
    expect(await html(asha, '/spin')).toContain('No records to put on: none in the collection, or every copy is out on loan.');
    const page = await html(asha, `/spin?tag=${encodeURIComponent('<script>alert(1)</script>')}`);
    expect(page).not.toContain('<script>alert(1)');
    expect(page).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('is linked from the Overview and from a shelf showing records — and not from a shelf without any', async () => {
    const { asha } = await household();
    const overview = await html(asha, '/');
    expect(overview).toContain('<a href="/spin">What should we spin tonight?</a>');
    expect(overview).toContain('Pick from 8 records');
    const shelfPage = await html(asha, `/libraries/${shelf}`);
    expect(shelfPage).toContain('<a href="/spin" class="btn">Spin tonight</a>');

    const books = await createLibrary(env.DB, 'Books');
    await createItem(env.DB, { libraryId: books.id, mediaType: 'book', title: 'Just a book', details: '{}' });
    expect(await html(asha, `/libraries/${books.id}`)).not.toContain('href="/spin"');
    expect(await html(asha, `/libraries/${books.id}?type=vinyl`)).toContain('href="/spin"');
  });

  it('leaves the Overview without the link when no record is in the collection', async () => {
    const asha = await member('asha', 'admin');
    const lib = await createLibrary(env.DB, 'Shelf');
    await createItem(env.DB, { libraryId: lib.id, mediaType: 'vinyl', title: 'Wishlist record', copies: 0, details: '{}' });
    expect(await html(asha, '/')).not.toContain('href="/spin"');
  });
});

// ---------- in the app only ----------

describe('in the app only', () => {
  it('sends a signed-out visitor to log in', async () => {
    await household();
    const res = await as(null, '/spin');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login');
    const htmx = await as(null, '/spin?pick=1', { htmx: true });
    expect(htmx.status).toBe(401);
    expect(htmx.headers.get('HX-Redirect')).toBe('/login');
  });

  it('is not linked from share pages', async () => {
    const { r } = await household();
    const token = newShareToken();
    await createShare(env.DB, { token, libraryId: shelf!, name: 'Our records' });
    expect(await (await as(null, `/share/${token}`)).text()).not.toContain('/spin');
    expect(await (await as(null, `/share/${token}/items/${r.blue.id}`)).text()).not.toContain('/spin');
  });
});

// ---------- D1 calls ----------

describe('D1 calls', () => {
  const calls = async (who: Member, path: string, htmx = false) => {
    const budget = { left: 1000 };
    const headers: Record<string, string> = { cookie: who.cookie };
    if (htmx) headers['HX-Request'] = 'true';
    const ctx = createExecutionContext();
    const res = await app.fetch(new Request(`http://nalanda.test${path}`, { headers }), { ...env, DB: budgeted(env.DB, budget) } as Bindings, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    await res.text();
    return 1000 - budget.left;
  };

  it('is one call for the results and the form’s choices, whatever the filters or the catalog’s size', async () => {
    const { asha, r } = await household();
    const paths = ['/spin', '/spin?format=lp&tag=rock&decade=1970&rest=6', '/spin?pick=1', `/spin?rest=never&pick=1&not=${r.cd.id}`];
    // the whole page: the session, the sidebar's shelves, the results with the choices (one batch); for htmx, two
    for (const p of paths) expect([await calls(asha, p), await calls(asha, p, true)]).toEqual([3, 2]);

    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 400)
       INSERT INTO items (library_id, media_type, title, details, formats, published)
       SELECT ?1, 'vinyl', 'Record ' || i, '{}', CASE i % 3 WHEN 0 THEN 'lp' WHEN 1 THEN 'lp,cd' ELSE '7in' END, CAST(1950 + i % 70 AS TEXT) FROM n`,
    )
      .bind(shelf)
      .run();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
       INSERT INTO plays (item_id, played_on, logged_by)
       SELECT (SELECT min(id) FROM items WHERE title = 'Record 1') + i % 400, date(?2, '-' || (i % 700) || ' days'), ?1 FROM n`,
    )
      .bind(asha.id, today)
      .run();
    for (const p of paths) expect([await calls(asha, p), await calls(asha, p, true)]).toEqual([3, 2]);
    const big = await html(asha, '/spin?format=lp');
    expect(big).toMatch(/Showing 60 of \d+, in random order/);
  });
});
