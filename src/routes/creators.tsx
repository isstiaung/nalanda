// Creators and publishers (ARCH.md §16 #72): everyone the catalog names as an author, designer or artist, and every
// publisher or label, each with a page of their items and what the signed-in member has finished of them. Signed-in
// only: share pages show an item's creators and publisher as text, nothing here.
import { Hono, type Context } from 'hono';
import type { FC } from 'hono/jsx';
import { itemsByCreator, itemsByPublisher, listCreators, listPublishers, shelfFlags, type ByNameRow } from '../db/queries';
import type { AppEnv } from '../env';
import { mainType, nameKey, ROLE_ORDER, type NameCount } from '../lib/creators';
import type { MediaType } from '../db/schema';
import type { PluralKey, StringKey, Translator } from '../i18n';
import { ItemGrid, Pagination } from '../views/components';
import { useI18n } from '../views/i18n';
import { page } from '../views/layout';

const creators = new Hono<AppEnv>();

const PER_PAGE = 60;

/** CREATOR_ROLE and PUBLISHER_ROLE (src/lib/creators.ts) as strings-table keys: one person, and an index group of them. */
type Roles = Record<MediaType, { one: StringKey; many: StringKey }>;
const CREATOR_ROLES: Roles = {
  book: { one: 'names.author', many: 'names.authors' },
  boardgame: { one: 'names.designer', many: 'names.designers' },
  vinyl: { one: 'names.artist', many: 'names.artists' },
  music: { one: 'names.artist', many: 'names.artists' },
  movie: { one: 'names.director', many: 'names.directors' },
  videogame: { one: 'names.developer', many: 'names.developers' },
  other: { one: 'names.creator', many: 'nav.creators' },
};
const PUBLISHER_ROLES: Roles = {
  book: { one: 'item.publisher', many: 'nav.publishers' },
  boardgame: { one: 'item.publisher', many: 'nav.publishers' },
  vinyl: { one: 'names.label', many: 'names.labels' },
  music: { one: 'names.label', many: 'names.labels' },
  movie: { one: 'names.studio', many: 'names.studios' },
  videogame: { one: 'item.publisher', many: 'nav.publishers' },
  other: { one: 'item.publisher', many: 'nav.publishers' },
};

type Kind = {
  /** the path these pages live under */
  base: '/creators' | '/publishers';
  title: StringKey;
  roles: Roles;
  empty: StringKey;
  list: (d1: D1Database) => Promise<NameCount[]>;
  items: (d1: D1Database, name: string, viewer: number) => Promise<ByNameRow[]>;
};

const CREATORS: Kind = {
  base: '/creators',
  title: 'nav.creators',
  roles: CREATOR_ROLES,
  empty: 'names.no_creators',
  list: listCreators,
  items: itemsByCreator,
};

const PUBLISHERS: Kind = {
  base: '/publishers',
  title: 'nav.publishers',
  roles: PUBLISHER_ROLES,
  empty: 'names.no_publishers',
  list: listPublishers,
  items: itemsByPublisher,
};

const href = (kind: Kind, name: string) => `${kind.base}/${encodeURIComponent(name)}`;

/** "12 books · 3 records" — what a name has, by kind, in ROLE_ORDER. */
const kindsLine = (i18n: Translator, name: NameCount) =>
  ROLE_ORDER.filter((type) => name.byType[type])
    .map((type) => i18n.n(KIND_COUNT[type], name.byType[type]!))
    .join(' · ');

const KIND_COUNT: Record<MediaType, PluralKey> = {
  book: 'media.book_count',
  boardgame: 'names.games',
  vinyl: 'names.records',
  music: 'names.records',
  movie: 'media.movie_count',
  videogame: 'media.videogame_count',
  other: 'share.items',
};

/** The index: every name, grouped by what it mostly is, with a box to narrow the list. */
const Index: FC<{ kind: Kind; names: NameCount[]; q: string; total: number }> = ({ kind, names, q, total }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const groups = ROLE_ORDER.map((type) => ({ type, names: names.filter((n) => mainType(n) === type) })).filter((g) => g.names.length);
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{t(kind.title)}</h1>
          <span class="sub">
            {i18n.n('names.sub', total)}
            {q ? ` · ${t('names.matching', { count: names.length })}` : ''}
          </span>
        </div>
      </div>
      <form method="get" action={kind.base} class="inline-form names-filter" role="search">
        <input type="search" name="q" value={q} placeholder={t('names.narrow_label')} aria-label={t('names.narrow_label')} />
        <button type="submit" class="btn">
          {t('names.narrow')}
        </button>
        {q ? (
          <a href={kind.base} class="btn">
            {t('names.clear')}
          </a>
        ) : null}
      </form>
      {names.length ? (
        groups.map((g) => (
          <section class="names-group">
            <p class="eyebrow">{t(kind.roles[g.type].many)}</p>
            <ol class="series-list">
              {g.names.map((n) => (
                <li>
                  <a href={href(kind, n.name)} class="series-name">
                    {n.name}
                  </a>
                  <span class="mono muted">{kindsLine(i18n, n)}</span>
                </li>
              ))}
            </ol>
          </section>
        ))
      ) : (
        <p class="muted">{t(total ? 'names.no_match' : kind.empty)}</p>
      )}
    </>
  );
};

async function indexPage(c: Context<AppEnv>, kind: Kind) {
  const q = (c.req.query('q') ?? '').replace(/\s+/g, ' ').trim().slice(0, 100);
  const all = await kind.list(c.env.DB);
  const needle = nameKey(q);
  const names = needle ? all.filter((n) => n.key.includes(needle)) : all;
  return page(c, c.get('i18n').t(kind.title), <Index kind={kind} names={names} q={q} total={all.length} />);
}

/** One name's page: its items as a shelf shows them, headed by what the name mostly is, and what you've finished. */
async function namePage(c: Context<AppEnv>, kind: Kind, raw: string) {
  const name = raw.replace(/\s+/g, ' ').trim();
  if (!name || name.length > 200) return c.notFound();
  const all = await kind.items(c.env.DB, name, c.get('user').id);
  if (!all.length) return c.notFound(); // a name the catalog doesn't carry: as a tag nothing carries
  const counts: NameCount = { name: all[0]!.creators ?? name, key: nameKey(name), total: all.length, byType: {} };
  for (const i of all) counts.byType[i.mediaType] = (counts.byType[i.mediaType] ?? 0) + 1;
  const i18n = c.get('i18n');
  const role = i18n.t(kind.roles[mainType(counts)].one);
  const finished = all.filter((i) => i.finishedByMe).length;
  const pageNum = Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1);
  const pages = Math.max(1, Math.ceil(all.length / PER_PAGE));
  const current = Math.min(pageNum, pages);
  const items = all.slice((current - 1) * PER_PAGE, current * PER_PAGE);
  const { onLoan: onLoanIds, wanted: wantedIds } = await shelfFlags(c.env.DB, items.map((i) => i.id));
  return page(
    c,
    name,
    <>
      <div class="page-head">
        <div>
          <h1>{name}</h1>
          <span class="sub">
            {role.toUpperCase()} · {kindsLine(i18n, counts).toUpperCase()}
            {finished ? ` · ${i18n.t('names.finished_by_you', { count: finished })}` : ''}
          </span>
        </div>
      </div>
      <ItemGrid items={items} onLoanIds={onLoanIds} wantedIds={wantedIds} />
      <Pagination page={current} pages={pages} makeHref={(p) => `${href(kind, name)}?page=${p}`} />
    </>,
  );
}

creators.get('/creators', (c) => indexPage(c, CREATORS));
creators.get('/creators/:name', (c) => namePage(c, CREATORS, c.req.param('name')));
creators.get('/publishers', (c) => indexPage(c, PUBLISHERS));
creators.get('/publishers/:name', (c) => namePage(c, PUBLISHERS, c.req.param('name')));

export default creators;
