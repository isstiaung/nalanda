// The spine view (ARCH.md §16 #109): a shelf's page as a row of spines. The server sends a list of links and classes
// for each spine's shape; the stylesheet draws them; public/spines.js takes each spine's colour from its cover, in the
// browser. Held here: the shape is the item's own and nothing else's, the page is a list a keyboard and a screen
// reader can use with every signal a listing shows said in words, the view costs no D1 call the covers don't, the six
// tones and every sampled colour carry their title at AA, and nothing of it reaches a share page.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { createLibrary, createLoan, createShare } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import { newShareToken } from '../src/lib/share';
import { SPINE_HEIGHTS, SPINE_TONES, SPINE_WIDTHS, spineCoverKey, spineShape, spineWidth } from '../src/lib/spines';
import app from '../src/index';
import { clearSharePageCache } from '../src/routes/share';
import { as, book, html, member, type Member } from './member-helpers';

const KEY = '0b9d6a52-3f0e-4c1b-9a77-5f2f0f6f1c11';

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

/** The spines of a page, in order: each link's href, classes, cover key and everything inside it. */
function spinesOf(page: string) {
  const shelf = /<ul class="spine-shelf">([\s\S]*?)<\/ul>/.exec(page)?.[1] ?? '';
  return [...shelf.matchAll(/<li class="spine-slot"><a href="([^"]+)" class="([^"]+)"(?: data-cover="([^"]+)")?>([\s\S]*?)<\/a><\/li>/g)].map((m) => ({
    href: m[1]!,
    classes: m[2]!.split(' '),
    cover: m[3],
    inner: m[4]!,
    // what a screen reader says: the link's text, less what is hidden from it
    name: m[4]!
      .replace(/<span class="spine-marks" aria-hidden="true">[\s\S]*?<\/span><\/span>/, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .trim(),
  }));
}

describe('a spine’s shape', () => {
  it('is the same for the same item every time, and inside what the stylesheet draws', () => {
    for (let id = 1; id <= 500; id++) {
      const shape = spineShape({ id, mediaType: 'book', length: (id * 7) % 900 });
      expect(spineShape({ id, mediaType: 'book', length: (id * 7) % 900 })).toEqual(shape);
      expect(shape.width).toBeGreaterThanOrEqual(1);
      expect(shape.width).toBeLessThanOrEqual(SPINE_WIDTHS);
      expect(shape.height).toBeGreaterThanOrEqual(1);
      expect(shape.height).toBeLessThanOrEqual(SPINE_HEIGHTS);
      expect(shape.tone).toBeGreaterThanOrEqual(1);
      expect(shape.tone).toBeLessThanOrEqual(SPINE_TONES);
    }
  });

  it('uses every height and every tone across a shelf, so a row is neither a bar chart nor one colour', () => {
    const shapes = Array.from({ length: 60 }, (_, i) => spineShape({ id: i + 1, mediaType: 'book', length: 300 }));
    expect(new Set(shapes.map((s) => s.height)).size).toBe(SPINE_HEIGHTS);
    expect(new Set(shapes.map((s) => s.tone)).size).toBe(SPINE_TONES);
  });

  it('takes a book’s width from its pages, clamped, and a middling one when the pages are unknown', () => {
    expect(spineWidth('book', 40)).toBe(1);
    expect(spineWidth('book', 119)).toBe(1);
    expect(spineWidth('book', 120)).toBe(2);
    expect(spineWidth('book', 320)).toBe(4);
    expect(spineWidth('book', 749)).toBe(6);
    expect(spineWidth('book', 750)).toBe(SPINE_WIDTHS);
    expect(spineWidth('book', 1_000_000)).toBe(SPINE_WIDTHS);
    for (const unknown of [null, 0, -5]) expect(spineWidth('book', unknown)).toBe(3);
    // widths never go down as pages go up
    let last = 0;
    for (let pages = 1; pages < 1200; pages += 7) {
      const w = spineWidth('book', pages);
      expect(w).toBeGreaterThanOrEqual(last);
      last = w;
    }
  });

  it('never reads a record’s minutes or a game’s play time as pages', () => {
    for (const type of ['vinyl', 'boardgame'] as const) {
      expect(spineWidth(type, 45)).toBe(spineWidth(type, null));
      expect(spineWidth(type, 900)).toBe(spineWidth(type, null));
      expect(spineShape({ id: 9, mediaType: type, length: 45 }).kind).toBe(type);
    }
  });

  it('names a cover to the browser only by a UUID', () => {
    expect(spineCoverKey(KEY)).toBe(KEY);
    for (const no of [null, '', 'cover.jpg', `${KEY}/../x`, 'https://example.com/a.jpg', `${KEY} `]) expect(spineCoverKey(no)).toBeUndefined();
  });
});

describe('the stylesheet’s spines', () => {
  /** A theme's tokens: the `--name: #hex` pairs of a block of app.css. */
  const tokens = (block: string) => new Map([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})\b/g)].map((m) => [m[1]!, m[2]!]));
  const lum = (hex: string) =>
    [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);
  const ratio = (a: string, b: string) => (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);

  it('draw every width, height and tone the server can ask for', async () => {
    const css = await (await env.ASSETS.fetch('http://nalanda.test/app.css')).text();
    for (let w = 1; w <= SPINE_WIDTHS; w++) expect(css).toMatch(new RegExp(`\\.spine-w${w} \\{ --spine-w: (\\d+)px; \\}`));
    expect(css).not.toContain(`.spine-w${SPINE_WIDTHS + 1} `);
    for (let h = 1; h <= SPINE_HEIGHTS; h++) expect(css).toContain(`.spine-h${h} {`);
    for (let t = 1; t <= SPINE_TONES; t++) expect(css).toContain(`.spine-tone${t} {`);
    expect(css).not.toContain(`.spine-tone${SPINE_TONES + 1} `);
    // no spine is a smaller target than WCAG 2.5.8 allows
    for (const m of css.matchAll(/--spine-w: (\d+)px/g)) expect(Number(m[1])).toBeGreaterThanOrEqual(24);
  });

  it('set every tone’s title at 4.5:1 or better, on the palm leaf and by lamplight', async () => {
    const css = await (await env.ASSETS.fetch('http://nalanda.test/app.css')).text();
    const light = tokens(/:root \{([\s\S]*?)\n\}/.exec(css)![1]!);
    const dark = tokens(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([\s\S]*?)\n  \}/.exec(css)![1]!);
    const tones = [...css.matchAll(/\.spine-tone\d \{ --spine-bg: var\(--([\w-]+)\); --spine-ink: var\(--([\w-]+)\); \}/g)];
    expect(tones).toHaveLength(SPINE_TONES);
    for (const [rule, bg, ink] of tones) {
      for (const [theme, set] of [['light', light], ['dark', dark]] as const) {
        expect(set.has(bg!) && set.has(ink!), `${rule}: tokens in ${theme}`).toBe(true);
        const r = ratio(set.get(bg!)!, set.get(ink!)!);
        expect(r, `${rule} in ${theme}: ${r.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      }
      // vermilion is circulation and danger, gold is ratings: neither is a spine
      expect(['stamp', 'brass']).not.toContain(bg);
    }
    // two of the six are bookcloth — madder and moss — tokens of the spines' own, used by nothing else
    expect(tones.map((t) => t[1])).toEqual(expect.arrayContaining(['spine-madder', 'spine-moss']));
    for (const own of ['spine-madder', 'spine-moss']) {
      const uses = [...css.matchAll(new RegExp(`^.*var\\(--${own}(-ink)?\\).*$`, 'gm'))].map((m) => m[0]);
      expect(uses.length).toBeGreaterThan(0);
      for (const line of uses) expect(line, own).toMatch(/^\.spine-tone\d /);
      // and neither sits near vermilion or gold: a red or yellow spine beside a Lent mark would read as a warning
      for (const set of [light, dark]) {
        const [r, g, b] = [1, 3, 5].map((i) => parseInt(set.get(own)!.slice(i, i + 2), 16)) as [number, number, number];
        const max = Math.max(r, g, b);
        const saturation = max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
        expect(saturation, `${own} ${set.get(own)}`).toBeLessThan(0.65); // --stamp is 0.85 and 0.69, --brass 0.91 and 0.78
      }
    }
  });
});

describe('a shelf as spines', () => {
  async function household() {
    const asha = await member('asha', 'admin');
    const ravi = await member('ravi');
    const shelf = await createLibrary(env.DB, 'Books');
    return { asha, ravi, shelf };
  }

  it('is a list of links in the shelf’s order, each one an item: its title the text, its creators in its name', async () => {
    const { asha, ravi, shelf } = await household();
    const thin = await book(asha, { libraryId: shelf.id, title: 'Ficciones', creators: 'Jorge Luis Borges', length: 90, coverKey: KEY });
    const thick = await book(asha, { libraryId: shelf.id, title: 'Middlemarch & more', creators: 'George Eliot', length: 880 });
    const record = await book(asha, { libraryId: shelf.id, title: 'Kind of Blue', creators: 'Miles Davis', mediaType: 'vinyl', length: 45 });
    const game = await book(asha, { libraryId: shelf.id, title: 'Catan', mediaType: 'boardgame', length: 90 });
    for (const who of [asha, ravi]) {
      const page = await html(who, `/libraries/${shelf.id}?view=spines&sort=title`);
      const spines = spinesOf(page);
      expect(spines.map((s) => s.href)).toEqual([game, thin, record, thick].map((i) => `/items/${i.id}`));
      const [g, f, k, m] = spines as [(typeof spines)[0], (typeof spines)[0], (typeof spines)[0], (typeof spines)[0]];
      expect(f.inner).toContain('<span class="spine-title" title="Ficciones · Jorge Luis Borges">Ficciones</span>');
      expect(f.name).toBe('Ficciones · Jorge Luis Borges · Not started');
      expect(m.name).toBe('Middlemarch & more · George Eliot · Not started');
      // a record and a game have no reading status to say
      expect(k.name).toBe('Kind of Blue · Miles Davis');
      expect(g.name).toBe('Catan');
      // the shape: thin and thick by pages, a sleeve and a box by type
      expect(f.classes).toEqual(expect.arrayContaining(['spine', 'spine-book', 'spine-w1']));
      expect(m.classes).toEqual(expect.arrayContaining(['spine-book', `spine-w${SPINE_WIDTHS}`]));
      expect(k.classes).toContain('spine-vinyl');
      expect(g.classes).toContain('spine-boardgame');
      // the cover is named for the script by its key, and only where there is one; no image is in the list
      expect(f.cover).toBe(KEY);
      expect(m.cover).toBeUndefined();
      expect(/<ul class="spine-shelf">[\s\S]*?<\/ul>/.exec(page)![0]).not.toContain('<img');
      expect(page).toContain('<script src="/spines.js" defer=""></script>');
      // nothing here styles or scripts inline
      for (const s of spines) expect(s.inner).not.toMatch(/\sstyle=|\son[a-z]+=/);
    }
  });

  it('says in words, and marks with a shape, what a listing’s pills say: reading, lent, not owned, wanted, borrowed', async () => {
    const { asha, shelf } = await household();
    const reading = await book(asha, { libraryId: shelf.id, title: 'A reading' });
    const lent = await book(asha, { libraryId: shelf.id, title: 'B lent' });
    const logged = await book(asha, { libraryId: shelf.id, title: 'C logged', copies: 0 });
    const plain = await book(asha, { libraryId: shelf.id, title: 'D plain' });
    expect((await as(asha, `/items/${reading.id}/reads/start`, { body: {} })).status).toBeLessThan(400);
    await createLoan(env.DB, { itemId: lent.id, borrower: 'Meera' });
    await env.DB.prepare('INSERT INTO wants (user_id, item_id) VALUES (?1, ?2)').bind(asha.id, logged.id).run();

    const page = await html(asha, `/libraries/${shelf.id}?view=spines&sort=title`);
    const [r, l, n, p] = spinesOf(page);
    expect(r!.name).toBe('A reading · In progress');
    expect(r!.inner).toContain('<span class="spine-marks" aria-hidden="true"><span>◐</span></span>');
    expect(l!.name).toBe('B lent · Not started · Lent');
    expect(l!.inner).toContain('<span>↗</span>');
    expect(n!.name).toBe('C logged · Not started · Not owned · Wanted');
    expect(n!.inner).toContain('<span>○</span><span>♡</span>');
    expect(n!.classes).toContain('spine-ghost'); // and a dashed edge
    expect(p!.name).toBe('D plain · Not started');
    expect(p!.inner).not.toContain('spine-marks');
    expect(p!.classes).not.toContain('spine-ghost');
    // the borrower is the loans pages', never a listing's
    expect(page).not.toContain('Meera');
    // the marks on this page, each with its words, for anyone who sees the shapes
    const legend = /<ul class="spine-legend" aria-label="What the marks mean">([\s\S]*?)<\/ul>/.exec(page)![1]!;
    expect(legend.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()).toBe('◐ In progress ↗ Lent ○ Not owned ♡ Wanted');
  });

  it('keeps the filters, the sort and the page in the toggle, and the view in the filter form and the pages', async () => {
    const { asha, shelf } = await household();
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 130)
       INSERT INTO items (library_id, media_type, title, details) SELECT ?1, 'book', 'Book ' || i, '{}' FROM n`,
    )
      .bind(shelf.id)
      .run();
    const table = await html(asha, `/libraries/${shelf.id}?sort=title&status=not_started`);
    expect(table).toContain(`href="/libraries/${shelf.id}?status=not_started&amp;sort=title&amp;view=spines"`);
    expect(table).not.toContain('spine-shelf');
    expect(table).not.toContain('/spines.js');

    const page = await html(asha, `/libraries/${shelf.id}?sort=title&status=not_started&view=spines&page=2`);
    // sixty a page, as the other views
    expect(spinesOf(page)).toHaveLength(60);
    expect(page).toContain(`<a href="/libraries/${shelf.id}?status=not_started&amp;sort=title&amp;view=spines" class="active">Spines</a>`);
    expect(page).toContain(`href="/libraries/${shelf.id}?status=not_started&amp;sort=title"`); // back to the table
    expect(page).toContain(`href="/libraries/${shelf.id}?status=not_started&amp;sort=title&amp;view=grid"`);
    expect(page).toContain('<input type="hidden" name="view" value="spines"/>');
    expect(page).toContain(`href="/libraries/${shelf.id}?status=not_started&amp;sort=title&amp;view=spines&amp;page=3"`);
    expect(page).toContain(`href="/libraries/${shelf.id}?view=spines"`); // Clear filters stays in the view
    // a spine is a link and nothing else: no checkbox, no bulk bar, no Columns menu
    expect(page).not.toContain('bulk-pick');
    expect(page).not.toContain('<form id="bulk"');
    expect(page).not.toContain('id="columns-menu"');

    // a saved view carries no display: the URL's own applies to it
    const saved = await as(asha, `/libraries/${shelf.id}/views`, { body: { name: 'Unread', params: 'status=not_started&sort=title&view=spines' } });
    const id = /saved=(\d+)/.exec(saved.headers.get('location') ?? '')?.[1];
    expect(id).toBeDefined();
    expect(await html(asha, `/libraries/${shelf.id}?saved=${id}`)).not.toContain('spine-shelf');
    const savedSpines = await html(asha, `/libraries/${shelf.id}?saved=${id}&view=spines`);
    expect(spinesOf(savedSpines)).toHaveLength(60);
    expect(savedSpines).toContain(`href="/libraries/${shelf.id}?saved=${id}&amp;view=spines&amp;page=2"`);
  });

  it('costs no D1 call the covers view doesn’t', async () => {
    const { asha, ravi, shelf } = await household();
    for (let i = 0; i < 5; i++) await book(asha, { libraryId: shelf.id, title: `Book ${i}`, copies: i % 2 });
    for (const who of [asha, ravi]) {
      const grid = await calls(who, `/libraries/${shelf.id}?view=grid`);
      expect(await calls(who, `/libraries/${shelf.id}?view=spines`)).toBe(grid);
      expect(await calls(who, `/libraries/${shelf.id}?view=spines&sort=title&status=not_started`)).toBe(await calls(who, `/libraries/${shelf.id}?view=grid&sort=title&status=not_started`));
      expect(grid).toBeLessThan(50);
    }
  });

  it('never reaches a share page, whatever its address asks for', async () => {
    const { asha, shelf } = await household();
    await book(asha, { libraryId: shelf.id, title: 'Ficciones', coverKey: KEY });
    const share = await createShare(env.DB, { token: newShareToken(), name: 'Ours', libraryId: shelf.id });
    clearSharePageCache();
    const page = await html(null, `/share/${share.token}?view=spines`);
    expect(page).toContain('Ficciones');
    for (const no of ['spine', 'Spines']) expect(page).not.toContain(no);
  });

  it('is signed-in only, and never kept by the browser', async () => {
    const { asha, shelf } = await household();
    const out = await as(null, `/libraries/${shelf.id}?view=spines`);
    expect(out.status).toBe(302);
    expect(out.headers.get('location')).toMatch(/^\/login/);
    expect((await as(asha, `/libraries/${shelf.id}?view=spines`)).headers.get('cache-control')).toBe('no-store');
  });
});

describe('a spine’s colour from its cover (public/spines.js)', () => {
  type RGB = [number, number, number];
  type Spines = { contrast: (a: RGB, b: RGB) => number; pair: (c: RGB) => { bg: RGB; ink: RGB }; dominant: (data: ArrayLike<number>) => RGB | null; hex: (c: RGB) => string; unhex: (s: string) => RGB; AA: number };
  let spines: Spines;
  /** A spine as the script meets it: its cover's key, and whatever the script sets on it. */
  const spine = (key: string) => {
    const set = new Map<string, string>();
    return { set, getAttribute: (n: string) => (n === 'data-cover' ? key : null), setAttribute: (n: string, v: string) => set.set(n, v), style: { setProperty: (n: string, v: string) => set.set(n, v) } };
  };
  const SEEN = '11111111-1111-4111-8111-111111111111';
  const NEW = '22222222-2222-4222-8222-222222222222';
  const GONE = '33333333-3333-4333-8333-333333333333';
  const page = { seenA: spine(SEEN), seenB: spine(SEEN), fresh: spine(NEW), gone: spine(GONE), odd: spine('../account') };
  const stored = new Map<string, string>([[`nalanda:spine:${SEEN}`, 'c81e1e']]);
  const fetched: string[] = [];

  beforeAll(async () => {
    // Just enough browser for the script to run once: five spines, a colour remembered for one cover, a cover that
    // loads as a mid grey (drawn onto a canvas that hands it back), and one that fails to load.
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(v: string) {
        fetched.push(v);
        queueMicrotask(() => (v.endsWith(GONE) ? this.onerror?.() : this.onload?.()));
      }
    }
    Object.assign(globalThis, {
      window: {},
      Image: FakeImage,
      localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) },
      document: {
        querySelectorAll: (sel: string) => (sel === 'a.spine[data-cover]' ? Object.values(page) : []),
        createElement: () => ({
          getContext: () => ({ drawImage: () => {}, getImageData: () => ({ data: Array.from({ length: 24 * 24 }, () => [128, 128, 128, 255]).flat() }) }),
        }),
      },
    });
    // @ts-expect-error -- a browser script with no types, run here against the page above
    await import('../public/spines.js');
    spines = (globalThis as unknown as { window: { nalandaSpines: Spines } }).window.nalandaSpines;
    await new Promise((r) => setTimeout(r, 0));
  });

  it('colours a spine from what it remembers of the cover, fetching only covers it has not seen, and remembers those by their key', () => {
    // seen before: both copies painted from storage, the cover never fetched
    for (const el of [page.seenA, page.seenB]) {
      expect(el.set.get('--spine-bg')).toBe('#c81e1e');
      expect(el.set.get('--spine-ink')).toBe('#fdfaf1');
      expect(el.set.get('data-spine-colour')).toBe('cover');
    }
    // new: fetched once from /covers, sampled, kept under the key — the sampled colour, and nothing else
    expect(fetched.sort()).toEqual([`/covers/${NEW}`, `/covers/${GONE}`]);
    expect(stored.get(`nalanda:spine:${NEW}`)).toBe('808080');
    expect([...stored.keys()].sort()).toEqual([`nalanda:spine:${SEEN}`, `nalanda:spine:${NEW}`]);
    // a mid grey carries neither ink at AA, so the spine's is moved until one does
    const bg = spines.unhex(page.fresh.set.get('--spine-bg')!.slice(1));
    const ink = spines.unhex(page.fresh.set.get('--spine-ink')!.slice(1));
    expect(bg).not.toEqual([128, 128, 128]);
    expect(spines.contrast(bg, ink)).toBeGreaterThanOrEqual(4.5);
    // a cover that is gone, and a key that is no key: the server's tone stays
    expect(page.gone.set.size).toBe(0);
    expect(page.odd.set.size).toBe(0);
    // colours only: nothing the script sets is a size
    for (const el of Object.values(page)) expect([...el.set.keys()].filter((k) => !['--spine-bg', '--spine-ink', 'data-spine-colour'].includes(k))).toEqual([]);
  });

  it('works contrast out as WCAG does', () => {
    expect(spines.contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 5);
    expect(spines.contrast([255, 255, 255], [255, 255, 255])).toBe(1);
    expect(spines.contrast([119, 119, 119], [255, 255, 255])).toBeCloseTo(4.48, 2); // #777 on white: the well-known near miss
    expect(spines.AA).toBe(4.5);
  });

  it('gives every colour a cover could be an ink that reads on it at AA — moving the colour when neither ink does', () => {
    let moved = 0;
    for (let r = 0; r <= 255; r += 15) {
      for (let g = 0; g <= 255; g += 15) {
        for (let b = 0; b <= 255; b += 15) {
          const { bg, ink } = spines.pair([r, g, b]);
          expect(spines.contrast(bg, ink), `rgb(${r}, ${g}, ${b})`).toBeGreaterThanOrEqual(4.5);
          for (const v of [...bg, ...ink]) expect(Number.isInteger(v) && v >= 0 && v <= 255).toBe(true);
          if (bg[0] !== r || bg[1] !== g || bg[2] !== b) moved++;
          // a colour that already reads is the cover's own, untouched
          else expect(Math.max(spines.contrast([r, g, b], [34, 29, 20]), spines.contrast([r, g, b], [253, 250, 241]))).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
    expect(moved).toBeGreaterThan(0); // the mid greys
    expect(moved).toBeLessThan(18 ** 3 / 4); // and not much else
  });

  it('takes the commonest colour of a cover, ignoring what is see-through', () => {
    const px = (c: number[], n: number) => Array.from({ length: n }, () => c).flat();
    expect(spines.dominant([...px([200, 30, 30, 255], 300), ...px([10, 10, 200, 255], 200), ...px([255, 255, 255, 0], 400)])).toEqual([200, 30, 30]);
    // near neighbours are one colour, averaged
    expect(spines.dominant([...px([200, 30, 30, 255], 2), ...px([204, 28, 26, 255], 2), ...px([0, 0, 0, 255], 3)])).toEqual([202, 29, 28]);
    expect(spines.dominant(px([0, 0, 0, 0], 10))).toBeNull();
    expect(spines.dominant([])).toBeNull();
  });

  it('keeps a colour as six hex digits', () => {
    expect(spines.hex([0, 15, 255])).toBe('000fff');
    expect(spines.unhex('000fff')).toEqual([0, 15, 255]);
  });
});
