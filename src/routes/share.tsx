// PUBLIC routes — no session. Every field rendered here must come through
// toPublicItem() (src/lib/share.ts). See ARCH.md §9 and CLAUDE.md privacy invariants.
// The pages a link has only by a household switch, each off until an admin says (§16 #113–#115) — its ratings and
// reviews, what is being read now, its year in review — show an item through that same whitelist, and beyond it
// exactly what their decision lists: nothing joins one of them without its decision and docs/privacy.md saying so.
import { Hono, type Context } from 'hono';
import type { Child, FC, PropsWithChildren } from 'hono/jsx';
import {
  getItem,
  getSeries,
  shareWithLocale,
  getSiteSettings,
  giftExtras,
  listItems,
  namedReviews,
  playCount,
  shareGuardFacts,
  wantedAmong,
  feedItems,
  wantFeedItems,
  shareReviews,
  shareNow,
  shareYear,
  shareYears,
  type ShareReview,
  type SiteSettings,
} from '../db/queries';
import type { Item, Share } from '../db/schema';
import type { AppEnv } from '../env';
import { ledgerDate } from '../lib/dates';
import { atomFeed, entryHtml, FEED_ENTRIES, rfc3339, rssFeed, xmlEscape, type FeedEntry } from '../lib/feeds';
import { formatSeriesNumber } from '../lib/series';
import { isRecord } from '../lib/condition';
import { progressPercent } from '../lib/progress';
import { parseYear } from '../lib/yearreview';
import { ShareYearBody, YearLinks } from '../views/share-year';
import {
  isWantListShare,
  itemMatchesShare,
  shareFilters,
  toGiftItem,
  toPublicItem,
  previewText,
  type GiftItem,
  type LinkPreview,
  type PublicItem,
} from '../lib/share';
import { BggCredit, BOOK_SOURCES, BookCredit, bookCredit, fromBgg, type BookCreditLinks } from '../views/attribution';
import { languageName } from '../lib/language';
import { BuyLinks, CoverFallback, CustomProps, DetailsList, FormatPills, NotOwnedPill, Pagination, ProgressFill, RecordDetails, stars, WantedPill } from '../views/components';
import { I18n, lengthUnit, mediaCount, mediaLabel, useI18n } from '../views/i18n';
import { HouseholdFace, i18nOf } from '../views/layout';
import { resolveLocale, translator, type Translator } from '../i18n';

const share = new Hono<AppEnv>();

/**
 * The public pages are the app's many-readers surface, and D1's read quota is
 * shared with the authenticated app — so rendered share HTML is served from a
 * per-isolate memory cache. Memory (not the edge Cache API) because the Cache
 * API is a no-op on workers.dev domains; this shields bursts on any domain,
 * per colo isolate. Every successful mutation anywhere in the app clears this
 * isolate's cache (see index.ts), so the household's own edits go public
 * immediately; isolates the mutation never reached converge within the TTL or
 * on isolate eviction, whichever comes first. Consequence of the long TTL:
 * a ROTATED/REMOVED link can keep serving from an untouched isolate for up to
 * an hour (ARCH.md §16 #19). Only 200s are cached; entries are capped and
 * evicted oldest-first.
 */
const PAGE_TTL_MS = 60 * 60_000; // 1 hour
const PAGE_CACHE_MAX = 200;
const pageCache = new Map<string, { body: string; headers: [string, string][]; expires: number }>();

/**
 * How many pages each listing has, as its last render in this isolate counted them — learnt for nothing, since every
 * listing render counts. A page number past it is then answered here, with a redirect to the last page and no D1 call:
 * `?page=2`, `?page=3`… to no end used to be a fresh render each — a count over the whole view, 200 OK, a slot of its
 * own — so anyone holding one link could spend the household's D1 reads at will and evict every real page. Now a
 * listing costs at most one render per real page, and one more to learn the count. Bounded and aged like the cache,
 * and emptied with it: a count is as fresh as the pages beside it.
 */
const pageCounts = new Map<string, { pages: number; expires: number }>();

/**
 * The years each link's Year in review has (§16 #115), by token, as its last render in this isolate found them —
 * learnt for nothing, since every count of a year reads the list too. A year outside it is then answered with the 404
 * any unknown path gets, before D1 is asked to count anything: a 404 is never cached, and `/year/<any year>` used to run
 * the whole year's batch over the link's items each time, so anyone holding one link could spend the household's D1
 * reads at will. Bounded, aged and emptied as the page counts are: a list is as fresh as the pages beside it.
 */
const yearLists = new Map<string, { years: number[]; expires: number }>();

/** Called after a signed-in mutation (src/index.ts) — the "force cache update" hook. */
export function clearSharePageCache(): void {
  pageCache.clear();
  pageCounts.clear();
  yearLists.clear();
}

/** A page number as this app's own links write it: digits, no leading zero. Anything else is the first page. */
const PAGE_NUMBER = /^[1-9]\d{0,8}$/;

/**
 * The listing's page number from its query string — the one query parameter any share route reads. Normalised before
 * anything keys on it: `?page=0`, `?page=-7`, `?page=02` and `?page=x` are all the first page, one cache entry.
 */
const pageOf = (c: Context<AppEnv>) => {
  const raw = c.req.query('page') ?? '';
  return PAGE_NUMBER.test(raw) ? Number(raw) : 1;
};

/**
 * The paged pages: `/share/<token>` alone, and its Ratings and reviews page (§16 #113) — the item pages and feeds hang
 * below the listing, and none of them reads a query.
 */
const LISTING = /^\/share\/[^/]+(?:\/reviews)?\/?$/;

/** An item's id as this app's own links write it. Any other spelling is no item: the item route's constant-work miss. */
const ITEM_ID = /^[1-9]\d{0,14}$/;

/**
 * The link's row, and the page's language with it (§16 #93): the household's, with its own translation and display
 * font (§16 #96), read in the same call as the token and kept on the context, so renderShare() and the feed pay
 * nothing more for it. The household's switches come in that call too (§16 #113).
 */
async function linkFor(c: Context<AppEnv>, token: string): Promise<{ view: Share | null; settings: SiteSettings }> {
  const { share, language, translation, font, settings } = await shareWithLocale(c.env.DB, token);
  c.set('i18n', translator(resolveLocale(null, { language }), translation, font));
  return { view: share, settings };
}

const shareFor = async (c: Context<AppEnv>, token: string): Promise<Share | null> => (await linkFor(c, token)).view;

/**
 * The pages a household switched on for its share links, beyond the listing and its items (§16 #113): none unless an
 * admin said so, and never on a gift list, which is one member's want list and nothing else (§16 #53). With none, the
 * listing carries no link and no `rel="alternate"` to any of them — its bytes are what they were — and each route
 * answers as an unknown path under the token does.
 */
type Extras = { reviews: boolean; now: boolean; year: boolean };
const extrasOf = (view: Share, settings: SiteSettings): Extras => {
  const shelf = !isWantListShare(view);
  return { reviews: shelf && settings.reviewsOnShares, now: shelf && settings.nowOnShares, year: shelf && settings.yearOnShares };
};

/**
 * The page's canonical address: the host — feeds and link previews write absolute URLs — and the path as the router
 * read it, percent-escapes decoded. Keyed by the path as sent, `/share/%61bc…` was a second copy of `/share/abc…`,
 * and every character of a token could be spelt two ways.
 */
const canonical = (c: Context<AppEnv>) => `${new URL(c.req.url).origin}${c.req.path}`;

/**
 * The cache key: the canonical address plus the page number on a listing, and nothing else. The routes read no other
 * query parameter, so `?junk=1` is the same page, not a slot of its own: keyed by the whole URL, two hundred variants
 * of one token's address evicted every real page in the isolate.
 */
function cacheKey(c: Context<AppEnv>): string {
  return LISTING.test(c.req.path) ? `${canonical(c)}?page=${pageOf(c)}` : canonical(c);
}

/** A listing render says how many pages it found. */
function rememberPages(c: Context<AppEnv>, pages: number): void {
  const key = canonical(c);
  pageCounts.delete(key); // re-inserted last, so the oldest entry is the listing longest unrendered
  if (pageCounts.size >= PAGE_CACHE_MAX) {
    const oldest = pageCounts.keys().next().value;
    if (oldest !== undefined) pageCounts.delete(oldest);
  }
  pageCounts.set(key, { pages, expires: Date.now() + PAGE_TTL_MS });
}

/** A link's years, as a count of them just read them; kept as rememberPages() keeps a count. */
function rememberYears(token: string, years: number[]): void {
  yearLists.delete(token); // re-inserted last, so the oldest entry is the link longest uncounted
  if (yearLists.size >= PAGE_CACHE_MAX) {
    const oldest = yearLists.keys().next().value;
    if (oldest !== undefined) yearLists.delete(oldest);
  }
  yearLists.set(token, { years, expires: Date.now() + PAGE_TTL_MS });
}

/** A link's years as this isolate last read them, or null when it hasn't (or not within the hour). */
function knownYears(token: string): number[] | null {
  const known = yearLists.get(token);
  return known && known.expires > Date.now() ? known.years : null;
}

/**
 * A listing asked for a page past its last: sent to the last page — one of the real ones, cached as such — and never
 * rendered under the number asked for. The first page lives at the bare address, as the pagination links write it.
 * Null when the page asked for is a real one.
 */
function pastLastPage(c: Context<AppEnv>, pages: number): Response | null {
  if (pageOf(c) <= pages) return null;
  return c.redirect(pages > 1 ? `${c.req.path}?page=${pages}` : c.req.path);
}

share.use('*', async (c, next) => {
  // search engines never index a share page or its feeds: the header says so where a feed has no <head> for the meta
  c.header('X-Robots-Tag', 'noindex');
  // HEAD is answered as GET is — the router runs GET's handler for it and drops the body on the way out — so it is
  // served from the cache too, and what it renders on a miss is kept for the next reader: never a render of its own.
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next();
  if (LISTING.test(c.req.path)) {
    const known = pageCounts.get(canonical(c));
    const away = known && known.expires > Date.now() ? pastLastPage(c, known.pages) : null;
    if (away) return away;
  }
  const key = cacheKey(c);
  const hit = pageCache.get(key);
  if (hit && hit.expires > Date.now()) {
    return new Response(hit.body, { headers: [...hit.headers, ['x-cache', 'hit']] });
  }
  await next();
  if (c.res.status === 200) {
    const headers: [string, string][] = [...c.res.headers.entries()];
    const body = await c.res.text();
    if (pageCache.size >= PAGE_CACHE_MAX) {
      const oldest = pageCache.keys().next().value;
      if (oldest !== undefined) pageCache.delete(oldest);
    }
    pageCache.set(key, { body, headers, expires: Date.now() + PAGE_TTL_MS });
    c.res = new Response(body, { headers: [...headers, ['x-cache', 'miss']] });
  }
});

/**
 * `bgg`: the page shows a board game, so BoardGameGeek's logo is owed in the footer (ARCH.md §16 #44). `mark`: what
 * kind of page it is, above its name — a gift list says so (§16 #53). The page is in the household's language (§16
 * #93): its own few strings translated, the item's data as it is, never a member's choice.
 */
const ShareLayout: FC<
  PropsWithChildren<{ title: string; shelf: string; bgg?: boolean; books?: BookCreditLinks | null; mark?: string; preview?: LinkPreview; feeds?: string; reviewFeeds?: string }>
> = ({ title, shelf, bgg, books, mark, preview, feeds, reviewFeeds, children }) => {
  const i18n = useI18n();
  const { t } = i18n;
  return (
  <html lang={i18n.locale}>
    <head>
      <meta charset="utf-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1" />
      <meta name="robots" content="noindex" />
      <meta name="theme-color" content="#f6f2e7" media="(prefers-color-scheme: light)" />
      <meta name="theme-color" content="#171310" media="(prefers-color-scheme: dark)" />
      <title>{title}</title>
      {/* the link preview a chat app draws (§16 #71): what the page shows, nothing more; noindex above still holds */}
      {preview ? (
        <>
          <meta property="og:type" content="website" />
          <meta property="og:site_name" content="Nalanda" />
          <meta property="og:title" content={preview.title} />
          <meta property="og:description" content={preview.description} />
          <meta property="og:url" content={preview.url} />
          {preview.image ? <meta property="og:image" content={preview.image} /> : null}
          {preview.image && preview.imageAlt ? <meta property="og:image:alt" content={t('cover.alt', { title: preview.imageAlt })} /> : null}
          <meta name="twitter:card" content="summary" />
        </>
      ) : null}
      <link rel="icon" href="/logo.svg" type="image/svg+xml" />
      {/* the listing's feeds (§16 #86), for a reader to find */}
      {feeds ? (
        <>
          <link rel="alternate" type="application/atom+xml" title={`${title} — Atom`} href={`${feeds}/feed.atom`} />
          <link rel="alternate" type="application/rss+xml" title={`${title} — RSS`} href={`${feeds}/feed.rss`} />
        </>
      ) : null}
      {/* its ratings and reviews as feeds (§16 #113): only while an admin has that page switched on */}
      {reviewFeeds ? (
        <>
          <link rel="alternate" type="application/atom+xml" title={`${shelf} — ${t('share.ratings_reviews')} — Atom`} href={`${reviewFeeds}/reviews.atom`} />
          <link rel="alternate" type="application/rss+xml" title={`${shelf} — ${t('share.ratings_reviews')} — RSS`} href={`${reviewFeeds}/reviews.rss`} />
        </>
      ) : null}
      <link rel="stylesheet" href="/app.css" />
      {/* the household's display font for its language (§16 #96), after app.css so its --serif wins */}
      <HouseholdFace />
      {/* a cover that fails to load falls back to its media icon */}
      <script src="/covers.js" defer></script>
    </head>
    <body>
      <main class="share-shell">
        <div class="share-head">
          <div>
            <div class="brand-rule"></div>
            <div class="share-mark">{mark ?? t('share.mark')}</div>
            <h1>{shelf}</h1>
          </div>
        </div>
        {children}
        <footer class="share-footer">
          <span>
            {t('share.footer')} ·{' '}
            <span lang="sa">नालन्दा</span>
          </span>
          {/* §16 #134: a page showing a book credits where its details and cover are looked up, in words */}
          {books ? <BookCredit credit={books} /> : null}
          {bgg ? <BggCredit /> : null}
        </footer>
      </main>
    </body>
  </html>
  );
};

const PublicCard: FC<{ item: PublicItem; token: string }> = ({ item, token }) => {
  const i18n = useI18n();
  const { t } = i18n;
  return (
  <a href={`/share/${token}/items/${item.id}`} class="item-card">
    <div class="item-cover">
      {item.coverKey ? (
        <img
          class="cover-img"
          src={`/covers/${item.coverKey}`}
          alt={t('cover.alt', { title: item.title })}
          loading="lazy"
          data-fallback={item.mediaType}
        />
      ) : (
        <CoverFallback type={item.mediaType} title={item.title} />
      )}
    </div>
    <div class="item-meta">
      <strong>{item.title}</strong>
      {item.creators ? <small>{item.creators}</small> : null}
      <span class="mline">
        <small class="muted">{mediaLabel(i18n, item.mediaType)}</small>
        {item.rating ? <span class="rating">{stars(item.rating)}</span> : null}
        {item.readCount ? <small class="mono muted">{t('share.read_times_short', { count: item.readCount })}</small> : null}
        {!item.inCollection ? <NotOwnedPill /> : null}
        {item.wanted ? <WantedPill /> : null}
      </span>
    </div>
  </a>
  );
};

/** The page in the household's language (§16 #93): the whole tree renders inside its translator, as app pages do. */
async function renderShare(
  c: Context<AppEnv>,
  title: string,
  shelf: string,
  body: Child,
  opts: { bgg?: boolean; books?: BookCreditLinks | null; mark?: string; preview?: LinkPreview; feeds?: string; reviewFeeds?: string } = {},
) {
  const i18n = await i18nOf(c);
  return c.html(
    `<!doctype html>${(
      <I18n.Provider value={i18n}>
        <ShareLayout title={title} shelf={shelf} bgg={opts.bgg} books={opts.books} mark={opts.mark} preview={opts.preview} feeds={opts.feeds} reviewFeeds={opts.reviewFeeds}>
          {body}
        </ShareLayout>
      </I18n.Provider>
    )}`,
  );
}

// ---------- link previews (ARCH.md §16 #71) ----------

/** An absolute URL on this instance, as a preview needs: a chat app fetches it from elsewhere. */
const absolute = (c: Context<AppEnv>, path: string) => new URL(path, c.req.url).toString();

/** The first cover a listing shows, as the preview's picture, and whose it is; none when no item on the page has one. */
function firstCover(c: Context<AppEnv>, items: Array<{ coverKey: string | null; title: string }>): Pick<LinkPreview, 'image' | 'imageAlt'> {
  const first = items.find((i) => i.coverKey);
  return first?.coverKey ? { image: absolute(c, `/covers/${first.coverKey}`), imageAlt: first.title } : { image: null, imageAlt: null };
}

/** "12 items · a shared shelf from a Nalanda home library": the count the page's eyebrow shows, and what kind of page. */
const countLine = (i18n: Translator, total: number, kind: 'shelf' | 'tag' | 'want') =>
  i18n.t(`share.preview_${kind}`, { items: i18n.n('share.items', total) });

/** An item page's line: its creators and type, which page it's on, and the start of its description. */
function itemLine(i18n: Translator, item: { creators: string | null; mediaType: PublicItem['mediaType']; description: string | null }, on: string): string {
  const head = [item.creators, mediaLabel(i18n, item.mediaType), i18n.t('share.on_page', { name: on })].filter(Boolean).join(' · ');
  const more = previewText(item.description, 140);
  return more ? `${head} — ${more}` : head;
}

/** A gift list's title (§16 #53): its member's display name — only while names are on, as giftExtras() gives it — or none. */
const wantTitle = (i18n: Translator, owner: string | null) => (owner ? i18n.t('share.someones_want_list', { name: owner }) : i18n.t('share.want_list'));

// ---------- gift lists: a member's want list, published (ARCH.md §16 #53) ----------

/** A tag's link spans every shelf, so its pages don't call themselves a shelf. */
const shareMark = (i18n: Translator, view: Share) => (view.tag !== null ? i18n.t('share.mark_tag') : undefined);

const GiftCover: FC<{ item: GiftItem }> = ({ item }) =>
  item.coverKey ? (
    <img class="cover-img" src={`/covers/${item.coverKey}`} alt={useI18n().t('cover.alt', { title: item.title })} loading="lazy" data-fallback={item.mediaType} />
  ) : (
    <CoverFallback type={item.mediaType} title={item.title} />
  );

/** An item already on the household's shelves: a giver can skip it. The derived boolean only — never a count. */
const OnShelvesPill: FC = () => <span class="pill">{useI18n().t('share.on_shelves')}</span>;

const GiftCard: FC<{ item: GiftItem; token: string }> = ({ item, token }) => (
  <li class="want-card">
    <a href={`/share/${token}/items/${item.id}`} class="want-cover" tabindex={-1} aria-hidden="true">
      <GiftCover item={item} />
    </a>
    <div class="want-body">
      <a href={`/share/${token}/items/${item.id}`} class="want-title">
        {item.title}
      </a>
      {item.creators ? <small class="want-creators">{item.creators}</small> : null}
      <span class="mline">
        <small class="muted">{mediaLabel(useI18n(), item.mediaType)}</small>
        {item.inCollection ? <OnShelvesPill /> : null}
      </span>
      <BuyLinks links={item.purchaseLinks} />
    </div>
  </li>
);

/** A gift list: every item its member wants now, on any shelf, with the household's purchase links, and nothing else. */
async function giftListPage(c: Context<AppEnv>, view: Share & { wantUserId: number }, token: string, pageNum: number) {
  const { items, total, page: current, pages } = await listItems(c.env.DB, view.libraryId, { ...shareFilters(view), page: pageNum });
  rememberPages(c, pages);
  const away = pastLastPage(c, pages);
  if (away) return away;
  // the page's links and the member's public name, in one call
  const { owner, links } = await giftExtras(
    c.env.DB,
    view.wantUserId,
    items.map((i) => i.id),
  );
  const i18n = await i18nOf(c);
  const { t, n } = i18n;
  const gifts = items.map((i) => toGiftItem(i, links.get(i.id) ?? []));
  const title = wantTitle(i18n, owner);
  const preview: LinkPreview = {
    title,
    description: countLine(i18n, total, 'want'),
    ...firstCover(c, gifts),
    url: absolute(c, `/share/${token}`),
  };
  return renderShare(
    c,
    title,
    title,
    <>
      <p class="eyebrow">{n('share.items', total)}</p>
      {gifts.length ? (
        <ol class="want-list">
          {gifts.map((g) => (
            <GiftCard item={g} token={token} />
          ))}
        </ol>
      ) : (
        <p class="muted">{t('share.nothing_on_list')}</p>
      )}
      <Pagination page={current} pages={pages} makeHref={(p) => `/share/${token}?page=${p}`} />
    </>,
    { bgg: gifts.some(fromBgg), books: gifts.some((g) => bookCredit(g, {})) ? BOOK_SOURCES : null, mark: t('share.mark_want'), preview, feeds: `/share/${token}` },
  );
}

/** One item on a gift list: what finding the right one takes, and where to buy it. */
async function giftItemPage(c: Context<AppEnv>, view: Share & { wantUserId: number }, token: string, item: Item) {
  const { owner, links } = await giftExtras(c.env.DB, view.wantUserId, [item.id]);
  const i18n = await i18nOf(c);
  const { t } = i18n;
  const gift = toGiftItem(item, links.get(item.id) ?? []);
  const title = wantTitle(i18n, owner);
  const preview: LinkPreview = {
    title: gift.title,
    description: itemLine(i18n, gift, title),
    image: gift.coverKey ? absolute(c, `/covers/${gift.coverKey}`) : null,
    imageAlt: gift.coverKey ? gift.title : null,
    url: absolute(c, `/share/${token}/items/${gift.id}`),
  };
  return renderShare(
    c,
    `${gift.title} · ${title}`,
    title,
    <article class="item-detail">
      <div class="item-detail-cover">
        <GiftCover item={gift} />
      </div>
      <div class="item-detail-body">
        <hgroup>
          <h1>{gift.title}</h1>
          {gift.originalTitle ? <p class="original-title muted">{gift.originalTitle}</p> : null}
          {gift.creators ? <p>{gift.creators}</p> : null}
        </hgroup>
        <dl class="props">
          <dt>{t('item.type')}</dt>
          <dd>
            {mediaLabel(i18n, gift.mediaType)} <FormatPills formats={gift.formats} />
          </dd>
          {gift.language ? (
            <>
              <dt>{t('item.language')}</dt>
              <dd>{languageName(gift.language)}</dd>
            </>
          ) : null}
          {gift.inCollection ? (
            <>
              <dt>{t('item.holding')}</dt>
              <dd>
                <OnShelvesPill /> {t('share.already_on_shelves')}
              </dd>
            </>
          ) : null}
          {gift.published ? (
            <>
              <dt>{t('item.published')}</dt>
              <dd>{gift.published}</dd>
            </>
          ) : null}
          {gift.publisher ? (
            <>
              <dt>{t('item.publisher')}</dt>
              <dd>{gift.publisher}</dd>
            </>
          ) : null}
          {gift.length ? (
            <>
              <dt>{t('item.length')}</dt>
              <dd class="mono">
                {gift.length} {lengthUnit(i18n, gift.mediaType)}
              </dd>
            </>
          ) : null}
        </dl>
        {gift.description ? <p class="prewrap">{gift.description}</p> : null}
        {gift.purchaseLinks.length ? (
          <div class="detail-section">
            <p class="eyebrow">{t('share.where_to_buy')}</p>
            <BuyLinks links={gift.purchaseLinks} />
          </div>
        ) : null}
        <p class="back-link">
          <a href={`/share/${token}`}>{t('share.back_to', { name: title })}</a>
        </p>
      </div>
    </article>,
    { bgg: fromBgg(gift), books: bookCredit(gift, {}), mark: t('share.mark_want'), preview },
  );
}

/**
 * Any share URL that doesn't resolve — unknown or rotated token, an item outside the view, a mistyped path. One
 * fixed page for all of them: no share name, no shelf, no title, so it can't confirm what a link was or held.
 */
export async function shareNotFound(c: Context<AppEnv>) {
  c.status(404);
  const { t } = await i18nOf(c);
  return renderShare(c, t('share.not_found'), t('share.not_found'), <p class="muted">{t('share.not_found_text')}</p>);
}

/** The listing's links to the pages switched on for it (§16 #113); nothing at all — not an empty element — with none. */
const MoreLinks: FC<{ token: string; extras: Extras }> = ({ token, extras }) => {
  const { t } = useI18n();
  if (!extras.reviews && !extras.now && !extras.year) return null;
  return (
    <nav class="share-more" aria-label={t('share.more')}>
      {extras.reviews ? <a href={`/share/${token}/reviews`}>{t('share.ratings_reviews')}</a> : null}
      {extras.now ? <a href={`/share/${token}/now`}>{t('share.now')}</a> : null}
      {extras.year ? <a href={`/share/${token}/year`}>{t('share.year')}</a> : null}
    </nav>
  );
};

share.get('/:token', async (c) => {
  const token = c.req.param('token');
  const { view, settings } = await linkFor(c, token);
  if (!view) return c.notFound();
  const extras = extrasOf(view, settings);
  const pageNum = pageOf(c);
  if (isWantListShare(view)) return giftListPage(c, view, token, pageNum);
  const { items, total, page: current, pages } = await listItems(c.env.DB, view.libraryId, {
    ...shareFilters(view),
    page: pageNum,
  });
  // the count this render made is kept, and a page past the last is sent to the last rather than rendered under the
  // number asked for: the next such request is answered before D1 is asked anything
  rememberPages(c, pages);
  const away = pastLastPage(c, pages);
  if (away) return away;
  // §16 #53: the "Wanted" badge — someone here wants it and it isn't owned; a boolean, never whose
  const wanted = await wantedAmong(
    c.env.DB,
    items.filter((i) => i.copies === 0).map((i) => i.id),
  );
  const i18n = await i18nOf(c);
  const publicItems = items.map((i) => toPublicItem(i, { wanted: wanted.has(i.id) }));
  const preview: LinkPreview = {
    title: view.name,
    description: countLine(i18n, total, view.tag !== null ? 'tag' : 'shelf'),
    ...firstCover(c, publicItems),
    url: absolute(c, `/share/${token}`),
  };

  return renderShare(
    c,
    view.name,
    view.name,
    <>
      <p class="eyebrow">{i18n.n('share.items', total)}</p>
      <MoreLinks token={token} extras={extras} />
      <div class="item-grid">
        {publicItems.map((item) => (
          <PublicCard item={item} token={token} />
        ))}
      </div>
      <Pagination page={current} pages={pages} makeHref={(p) => `/share/${token}?page=${p}`} />
    </>,
    { bgg: publicItems.some(fromBgg), books: publicItems.some((p) => bookCredit(p, p.details)) ? BOOK_SOURCES : null, mark: shareMark(i18n, view), preview, feeds: `/share/${token}`, reviewFeeds: extras.reviews ? `/share/${token}` : undefined },
  );
});

/**
 * The link's feed (ARCH.md §16 #86), Atom or RSS: the newest additions among the items it exposes — for a gift list,
 * the newest wants — as the page shows them (toPublicItem, toGiftItem), each dated by when it was added or wanted,
 * never by a read. Cached with the pages (the middleware above), and gone with the token.
 */
async function feed(c: Context<AppEnv>, token: string, kind: 'atom' | 'rss') {
  const view = await shareFor(c, token);
  if (!view) return c.notFound();
  const gift = isWantListShare(view);
  const found = gift
    ? await wantFeedItems(c.env.DB, view.wantUserId, shareFilters(view), FEED_ENTRIES)
    : await feedItems(c.env.DB, view.libraryId, shareFilters(view), FEED_ENTRIES);
  const wanted = gift ? new Set<number>() : await wantedAmong(c.env.DB, found.filter((x) => x.item.copies === 0).map((x) => x.item.id));
  const i18n = await i18nOf(c); // the feed's own words in the household's language too (§16 #93)
  const title = gift ? wantTitle(i18n, (await giftExtras(c.env.DB, view.wantUserId, [])).owner) : view.name;
  // what a feed dates by (§16 #86): a shelf's entry by the day — never the time — its item was added; a gift list's
  // entries all by the day of the newest want, so one member's wanting is never dated item by item
  const newest = found[0]?.at;
  const entries: FeedEntry[] = found.map(({ item, at }) => {
    const pub = gift ? toGiftItem(item, []) : toPublicItem(item, { wanted: wanted.has(item.id) });
    const link = absolute(c, `/share/${token}/items/${pub.id}`);
    const image = pub.coverKey ? absolute(c, `/covers/${pub.coverKey}`) : null;
    const rating = 'rating' in pub ? pub.rating : null;
    const review = 'review' in pub ? pub.review : null;
    const summary = [pub.creators, rating !== null ? i18n.t('feed.rated', { rating }) : null].filter(Boolean).join(' · ');
    const updated = rfc3339(gift ? (newest ?? at) : at);
    return { id: link, title: pub.title, link, updated, summary, html: entryHtml({ image, title: pub.title, creators: pub.creators, rating, review }), image };
  });
  const meta = {
    title,
    link: absolute(c, `/share/${token}`),
    self: absolute(c, `/share/${token}/feed.${kind}`),
    updated: entries[0]?.updated ?? rfc3339(view.createdAt),
    description: gift ? i18n.t('feed.want_shared') : i18n.t('feed.shared'),
  };
  return c.body(kind === 'atom' ? atomFeed(meta, entries) : rssFeed(meta, entries), 200, {
    'content-type': kind === 'atom' ? 'application/atom+xml; charset=utf-8' : 'application/rss+xml; charset=utf-8',
  });
}

share.get('/:token/feed.atom', (c) => feed(c, c.req.param('token'), 'atom'));
share.get('/:token/feed.rss', (c) => feed(c, c.req.param('token'), 'rss'));

// ---------- a link's ratings and reviews, as a page and two feeds (ARCH.md §16 #113) ----------

/** How many entries the Ratings and reviews page shows at a time: as many as its feeds carry. */
const REVIEWS_PER_PAGE = FEED_ENTRIES;

/**
 * One entry as the page and the feeds show it: the item through the whitelist (toPublicItem() — its title, creators,
 * cover and "Not owned", nothing else of it), the member's rating and words, the DAY it is dated by, and a name only
 * while names are on for share pages — the display name, or "A member" as a shared item's page signs someone without
 * one (§16 #45). With names off `by` is null and the entry is unsigned: no name was read at all.
 */
function reviewEntry(i18n: Translator, r: ShareReview, names: boolean) {
  const item = toPublicItem(r.item);
  return { id: r.id, item, rating: r.rating, review: r.review, day: ledgerDate(r.at), by: names ? (r.by ?? i18n.t('share.a_member')) : null };
}

/** The link, if it has a Ratings and reviews page: a shelf's or a tag's, with the switch on. Else null — a 404. */
async function reviewsLink(c: Context<AppEnv>, token: string): Promise<{ view: Share; settings: SiteSettings } | null> {
  const { view, settings } = await linkFor(c, token);
  return view && extrasOf(view, settings).reviews ? { view, settings } : null;
}

share.get('/:token/reviews', async (c) => {
  const token = c.req.param('token');
  const found = await reviewsLink(c, token);
  if (!found) return c.notFound();
  const { view, settings } = found;
  const names = settings.namesOnShares;
  const asked = Math.min(Math.max(1, pageOf(c)), 100_000);
  const filters = shareFilters(view);
  const { reviews, total } = await shareReviews(c.env.DB, view.libraryId, filters, { names, limit: REVIEWS_PER_PAGE, offset: (asked - 1) * REVIEWS_PER_PAGE });
  const pages = Math.max(1, Math.ceil(total / REVIEWS_PER_PAGE));
  const current = Math.min(asked, pages);
  // as the listing does (§16 #19): the count is kept, and a page past the last is sent to the last rather than
  // rendered under the number asked for — the next such request is answered before D1 is asked anything
  rememberPages(c, pages);
  const away = pastLastPage(c, pages);
  if (away) return away;
  const i18n = await i18nOf(c);
  const { t, n } = i18n;
  const entries = reviews.map((r) => reviewEntry(i18n, r, names));
  const title = `${t('share.ratings_reviews')} · ${view.name}`;
  const preview: LinkPreview = {
    title,
    description: `${n('share.reviews_count', total)} · ${t('share.footer')}`,
    ...firstCover(c, entries.map((e) => e.item)),
    url: absolute(c, `/share/${token}/reviews`),
  };
  return renderShare(
    c,
    title,
    view.name,
    <>
      <h2 class="eyebrow">
        {t('share.ratings_reviews')} · {n('share.reviews_count', total)}
      </h2>
      {entries.length ? (
        <ol class="member-reviews share-reviews">
          {entries.map((e) => (
            <li id={`review-${e.id}`}>
              <p class="share-review-item">
                <a href={`/share/${token}/items/${e.item.id}`}>{e.item.title}</a>
                {e.item.creators ? <small class="muted">{e.item.creators}</small> : null}
                {!e.item.inCollection ? <NotOwnedPill /> : null}
              </p>
              <p class="review-by">
                {/* a display name or "A member" while names are on; unsigned otherwise — never a username */}
                {e.by !== null ? <span class="reviewer">{e.by}</span> : null}
                {e.rating ? <span class="rating">{stars(e.rating)}</span> : null}
                {/* the day it was written — never the time of day, never when anything was read */}
                <time class="mono muted" datetime={e.day}>
                  {e.day}
                </time>
              </p>
              {e.review ? <p class="prewrap">{e.review}</p> : null}
            </li>
          ))}
        </ol>
      ) : (
        <p class="muted">{t('share.reviews_none')}</p>
      )}
      <Pagination page={current} pages={pages} makeHref={(p) => `/share/${token}/reviews?page=${p}`} />
      <p class="back-link">
        <a href={`/share/${token}`}>{t('share.back_to', { name: view.name })}</a>
      </p>
    </>,
    { bgg: entries.some((e) => fromBgg(e.item)), books: entries.some((e) => bookCredit(e.item, {})) ? BOOK_SOURCES : null, mark: shareMark(i18n, view), preview, reviewFeeds: `/share/${token}` },
  );
});

/**
 * The same entries as a feed, the twenty newest (§16 #113), built as the additions feed is (§16 #86). An entry's id is
 * the review's own — the page's address and the review's number — so it stays the same when a display name changes,
 * names are switched, or the review is edited; it links to the item's share page.
 */
async function reviewsFeed(c: Context<AppEnv>, token: string, kind: 'atom' | 'rss') {
  const found = await reviewsLink(c, token);
  if (!found) return c.notFound();
  const { view, settings } = found;
  const { reviews } = await shareReviews(c.env.DB, view.libraryId, shareFilters(view), { names: settings.namesOnShares, limit: FEED_ENTRIES });
  const i18n = await i18nOf(c);
  const entries: FeedEntry[] = reviews.map((r) => {
    const e = reviewEntry(i18n, r, settings.namesOnShares);
    const link = absolute(c, `/share/${token}/items/${e.item.id}`);
    const image = e.item.coverKey ? absolute(c, `/covers/${e.item.coverKey}`) : null;
    const summary = [e.by, e.item.creators, e.rating !== null ? i18n.t('feed.rated', { rating: e.rating }) : null].filter(Boolean).join(' · ');
    const html = entryHtml({ image, title: e.item.title, creators: e.item.creators, rating: e.rating, review: e.review }) + (e.by !== null ? `<p>${xmlEscape(e.by)}</p>` : '');
    return { id: absolute(c, `/share/${token}/reviews#review-${e.id}`), title: e.item.title, link, updated: rfc3339(e.day), summary, html, image };
  });
  const meta = {
    title: `${view.name} — ${i18n.t('share.ratings_reviews')}`,
    link: absolute(c, `/share/${token}/reviews`),
    self: absolute(c, `/share/${token}/reviews.${kind}`),
    updated: entries[0]?.updated ?? rfc3339(view.createdAt),
    description: i18n.t('feed.reviews'),
  };
  return c.body(kind === 'atom' ? atomFeed(meta, entries) : rssFeed(meta, entries), 200, {
    'content-type': kind === 'atom' ? 'application/atom+xml; charset=utf-8' : 'application/rss+xml; charset=utf-8',
  });
}

share.get('/:token/reviews.atom', (c) => reviewsFeed(c, c.req.param('token'), 'atom'));
share.get('/:token/reviews.rss', (c) => reviewsFeed(c, c.req.param('token'), 'rss'));

// ---------- what a link's household is reading now, and played last (ARCH.md §16 #114) ----------

/**
 * A link's Reading now page: the books inside it that someone is reading at the moment — owned or not, a Not owned one
 * badged as a listing badges it — and its games and records in the order last played. Only while an admin has the page switched on; a gift list never has one. A book's page and
 * bar only while reading progress is on for share pages too, a reader's name only while names are — the display name,
 * or "A member" as a shared item's page signs someone without one. Never a start date or how long, never a play's
 * date or who played: the second list is titles, in order.
 */
share.get('/:token/now', async (c) => {
  const token = c.req.param('token');
  const { view, settings } = await linkFor(c, token);
  if (!view || !extrasOf(view, settings).now) return c.notFound();
  const names = settings.namesOnShares;
  const { reading, played } = await shareNow(c.env.DB, view.libraryId, shareFilters(view), { names, progress: settings.progressOnShares });
  const i18n = await i18nOf(c);
  const { t } = i18n;
  const lines = reading.map((r) => {
    const item = toPublicItem(r.item);
    // the whitelist's own rule for progress (owned, a book, a page recorded), for this line's page: a book the household
    // doesn't own is listed, with its Not owned badge, and shows no page here — its own share page shows none (§16 #13)
    const page = settings.progressOnShares && item.inCollection && item.mediaType === 'book' && r.page ? r.page : null;
    return { item, by: names ? (r.by ?? t('share.a_member')) : null, progress: page ? { page, length: item.length, percent: progressPercent(page, item.length) } : null };
  });
  const games = played.map((item) => toPublicItem(item));
  const books = new Set(lines.map((l) => l.item.id)).size;
  const title = `${t('share.now')} · ${view.name}`;
  const preview: LinkPreview = {
    title,
    description: `${mediaCount(i18n, 'book', books)} · ${t('share.footer')}`,
    ...firstCover(c, [...lines.map((l) => l.item), ...games]),
    url: absolute(c, `/share/${token}/now`),
  };
  return renderShare(
    c,
    title,
    view.name,
    <>
      <section aria-labelledby="now-reading">
        <h2 class="eyebrow" id="now-reading">
          {t('share.now')} · {mediaCount(i18n, 'book', books)}
        </h2>
        {lines.length ? (
          <ul class="share-now">
            {lines.map((l) => (
              <li>
                <p class="share-review-item">
                  <a href={`/share/${token}/items/${l.item.id}`}>{l.item.title}</a>
                  {l.item.creators ? <small class="muted">{l.item.creators}</small> : null}
                  {!l.item.inCollection ? <NotOwnedPill /> : null}
                </p>
                {l.by !== null || l.progress ? (
                  <p class="review-by">
                    {/* a display name or "A member" while names are on; nobody otherwise — never a username */}
                    {l.by !== null ? <span class="reviewer">{l.by}</span> : null}
                    {l.progress ? (
                      <span>
                        <span class="mono">{t('share.page', { page: l.progress.page })}</span>
                        {l.progress.length ? (
                          <>
                            {` ${t('share.of')} `}
                            <span class="mono">{l.progress.length}</span>
                          </>
                        ) : null}
                        {l.progress.percent !== null ? (
                          <>
                            {' · '}
                            <span class="mono">{l.progress.percent}%</span>
                          </>
                        ) : null}
                      </span>
                    ) : null}
                  </p>
                ) : null}
                {l.progress && l.progress.percent !== null ? (
                  <div class="progress-track" aria-hidden="true">
                    <ProgressFill percent={l.progress.percent} />
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">{t('share.now_reading_none')}</p>
        )}
      </section>
      {games.length ? (
        <section aria-labelledby="now-played">
          <h2 class="eyebrow" id="now-played">
            {t('share.now_played')}
          </h2>
          {/* the order is all it says: most recently played first — no date, no count, nobody (§16 #54) */}
          <ol class="share-now share-played">
            {games.map((g) => (
              <li>
                <p class="share-review-item">
                  <a href={`/share/${token}/items/${g.id}`}>{g.title}</a>
                  <small class="muted">{mediaLabel(i18n, g.mediaType)}</small>
                </p>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      <p class="back-link">
        <a href={`/share/${token}`}>{t('share.back_to', { name: view.name })}</a>
      </p>
    </>,
    { bgg: games.some(fromBgg), mark: shareMark(i18n, view), preview },
  );
});

// ---------- a link's year in review, and its members' goals (ARCH.md §16 #115) ----------

/**
 * A link's Year in review: the household's year counted over the items inside the link alone. `/year` is the newest
 * year the link has anything for; `/year/<year>` that year — and only a year with a dated finish or a play inside the
 * link exists at all, so a year with nothing (next year; this year on 1 January) answers as any unknown path does and
 * the cache never holds a page per number someone tried. Nothing here knows what today is.
 * Reading goals join it only while `goals_on_shares` and `names_on_shares` are both on, and only on a link that can
 * hold books — as a goal goes only to a connection's views that can (§16 #49).
 */
async function yearPage(c: Context<AppEnv>, token: string, raw?: string) {
  const { view, settings } = await linkFor(c, token);
  if (!view || !extrasOf(view, settings).year) return c.notFound();
  const filters = shareFilters(view);
  const i18n = await i18nOf(c);
  const { t, n } = i18n;
  let year = raw === undefined ? null : parseYear(raw);
  if (raw !== undefined && year === null) return c.notFound();
  // a year this link is known not to have: the same 404, before D1 counts anything (see yearLists)
  const known = knownYears(token);
  if (year !== null && known && !known.includes(year)) return c.notFound();
  if (year === null) {
    let years = known;
    if (!years) {
      years = await shareYears(c.env.DB, view.libraryId, filters);
      rememberYears(token, years);
    }
    year = years[0] ?? null;
    // nothing dated inside the link at all: the page the listing links to still exists, and says so
    if (year === null) {
      const title = `${t('share.year')} · ${view.name}`;
      return renderShare(
        c,
        title,
        view.name,
        <>
          <p class="muted">{t('share.year_nothing')}</p>
          <p class="back-link">
            <a href={`/share/${token}`}>{t('share.back_to', { name: view.name })}</a>
          </p>
        </>,
        { mark: shareMark(i18n, view) },
      );
    }
  }
  const goals = settings.goalsOnShares && settings.namesOnShares && (view.mediaType === null || view.mediaType === 'book');
  const review = await shareYear(c.env.DB, view.libraryId, filters, year, { goals });
  rememberYears(token, review.years);
  if (!review.years.includes(year)) return c.notFound();
  // the card a pasted link draws (§16 #71): the year and how many books — what the page's first figure says
  const headline = review.stats.books ? n('share.year_preview', review.stats.books, { year }) : t('share.year_preview_plays', { year });
  const preview: LinkPreview = {
    title: headline,
    description: `${view.name} · ${t('share.footer')}`,
    image: null,
    imageAlt: null,
    url: absolute(c, `/share/${token}/year/${year}`),
  };
  const games = review.plays.boardgame.plays > 0;
  return renderShare(
    c,
    `${year} · ${t('share.year')} · ${view.name}`,
    view.name,
    <>
      <ShareYearBody review={review} token={token} />
      <p class="back-link">
        <a href={`/share/${token}`}>{t('share.back_to', { name: view.name })}</a>
      </p>
    </>,
    { bgg: games, mark: shareMark(i18n, view), preview },
  );
}

share.get('/:token/year', (c) => yearPage(c, c.req.param('token')));
share.get('/:token/year/:year', (c) => yearPage(c, c.req.param('token'), c.req.param('year')));

share.get('/:token/items/:id', async (c) => {
  const token = c.req.param('token');
  const view = await shareFor(c, token);
  if (!view) return c.notFound();
  // Past a live token, every answer does the same work — the item, its tags, its play count and the settings, all at
  // once — and only then decides. Stopping early on a missing item made "no such item" measurably faster than "an item
  // outside this view", so a link's holder could time which ids exist. An id is the digits this app's links
  // write and nothing else: `01`, `1.0`, `1e0`, `0x1` and ` 1` all read as 1 through Number(), each a 200 at an address
  // of its own — a cache entry apiece for one page. They look up 0 now, which never exists: the same work, a 404, and
  // a 404 is never cached.
  const param = c.req.param('id');
  const id = ITEM_ID.test(param) ? Number(param) : 0;
  // Members' reviews are fetched here too, whatever the switch says, so a hit does no more work than a miss with names
  // on — the default for a new instance since §16 #49 — and are used only once the item is known to be in the view.
  // Its tags and who wants it (a gift list's guard, §16 #53) come in one call, for every id alike.
  // its tags, who wants it, and its shared quotes (§16 #77) come in one call, for every id alike
  const [item, { tags, wanters, quotes: shared, fields }, plays, settings, named] = await Promise.all([
    getItem(c.env.DB, id),
    shareGuardFacts(c.env.DB, id),
    // counted for every id, played or not, so a hit and a miss still do the same work; the whitelist keeps it for games
    // and records only (§16 #54)
    playCount(c.env.DB, id),
    getSiteSettings(c.env.DB),
    namedReviews(c.env.DB, id),
  ]);
  if (!item || !itemMatchesShare(view, item, tags, wanters)) return c.notFound(); // token only unlocks its own view
  if (isWantListShare(view)) return giftItemPage(c, view, token, item);
  const i18n = await i18nOf(c);
  const { t } = i18n;
  // §16 #45: each member's rating and review, by display name, only while an admin has names on for share pages
  // §16 #52: its series name and number are public catalogue data, like the publisher — never the gaps or "next up"
  const series = item.seriesId !== null ? await getSeries(c.env.DB, item.seriesId) : null;
  const reviews = settings.namesOnShares ? named : undefined;
  // §16 #53: the "Wanted" badge, from the wanters the guard already read — a boolean, never whose
  // §16 #77: a shared quote is shown whatever the names switch says; its writer's name only while names are on
  const quotes = shared.map((q) => (settings.namesOnShares ? q : { ...q, by: null }));
  // §16 #95: the custom fields switched on for share pages, by name — the whitelist keeps the others back
  const pub = toPublicItem(item, { progress: settings.progressOnShares, reviews, plays, series, wanted: wanters.length > 0, quotes, customFields: fields });
  const preview: LinkPreview = {
    title: pub.title,
    description: itemLine(i18n, pub, view.name),
    image: pub.coverKey ? absolute(c, `/covers/${pub.coverKey}`) : null,
    imageAlt: pub.coverKey ? pub.title : null,
    url: absolute(c, `/share/${token}/items/${pub.id}`),
  };

  return renderShare(
    c,
    `${pub.title} · ${view.name}`,
    view.name,
    <article class="item-detail">
      <div class="item-detail-cover">
        {pub.coverKey ? (
          <img class="cover-img" src={`/covers/${pub.coverKey}`} alt={t('cover.alt', { title: pub.title })} data-fallback={pub.mediaType} />
        ) : (
          <CoverFallback type={pub.mediaType} title={pub.title} />
        )}
      </div>
      <div class="item-detail-body">
        <hgroup>
          <h1>{pub.title}</h1>
          {pub.originalTitle ? <p class="original-title muted">{pub.originalTitle}</p> : null}
          {pub.creators ? <p>{pub.creators}</p> : null}
        </hgroup>
        {tags.length ? (
          <p>
            {tags.map((tag) => (
              <span class="tag">{tag}</span>
            ))}
          </p>
        ) : null}
        <dl class="props">
          <dt>{t('item.type')}</dt>
          <dd>
            {mediaLabel(i18n, pub.mediaType)} <FormatPills formats={pub.formats} />
          </dd>
          {pub.language ? (
            <>
              <dt>{t('item.language')}</dt>
              <dd>{languageName(pub.language)}</dd>
            </>
          ) : null}
          {pub.series ? (
            <>
              <dt>{t('item.series')}</dt>
              <dd>
                {pub.series.name}
                {pub.series.number !== null ? <span class="mono">#{formatSeriesNumber(pub.series.number)}</span> : null}
              </dd>
            </>
          ) : null}
          {pub.progress ? (
            <>
              <dt>{t('share.reading')}</dt>
              <dd>
                <span class="mono">{t('share.page', { page: pub.progress.page })}</span>
                {pub.progress.length ? (
                  <>
                    {` ${t('share.of')} `}
                    <span class="mono">{pub.progress.length}</span>
                  </>
                ) : null}
                {pub.progress.percent !== null ? (
                  <>
                    {' · '}
                    <span class="mono">{pub.progress.percent}%</span>
                    <div class="progress-track" aria-hidden="true">
                      <ProgressFill percent={pub.progress.percent} />
                    </div>
                  </>
                ) : null}
              </dd>
            </>
          ) : null}
          {!pub.inCollection ? (
            <>
              <dt>{t('item.holding')}</dt>
              <dd>
                <NotOwnedPill />
                {/* No status on share pages, so no claim it was read: a Goodreads to-read entry is Not owned too.
                    Wanted, it's on its way — or hoped to be (§16 #53). */}
                {pub.wanted ? (
                  <>
                    <WantedPill /> {t('share.wanted_not_here')}
                  </>
                ) : (
                  ` ${t('share.in_catalogue')}`
                )}
              </dd>
            </>
          ) : null}
          {pub.rating ? (
            <>
              <dt>{t('item.rating')}</dt>
              <dd>
                <span class="rating">{stars(pub.rating)}</span>
              </dd>
            </>
          ) : null}
          {pub.readCount ? (
            <>
              <dt>{t('share.read')}</dt>
              <dd class="mono">{t('share.read_times', { count: pub.readCount })}</dd>
            </>
          ) : null}
          {pub.playCount ? (
            <>
              {/* how many times, never when (§16 #54) */}
              <dt>{t('share.played')}</dt>
              <dd class="mono">{pub.playCount === 1 ? t('share.played_once') : t('share.played_times', { count: pub.playCount })}</dd>
            </>
          ) : null}
          {pub.published ? (
            <>
              <dt>{t('item.published')}</dt>
              <dd>{pub.published}</dd>
            </>
          ) : null}
          {pub.publisher ? (
            <>
              <dt>{t('item.publisher')}</dt>
              <dd>{pub.publisher}</dd>
            </>
          ) : null}
          {pub.length ? (
            <>
              <dt>{t('item.length')}</dt>
              <dd class="mono">
                {pub.length} {lengthUnit(i18n, pub.mediaType)}
              </dd>
            </>
          ) : null}
        </dl>
        {/* the custom fields an admin switched on for share pages (§16 #95), by name; the rest never reach here */}
        <CustomProps entries={pub.custom ?? []} />
        {pub.description ? <p class="prewrap">{pub.description}</p> : null}
        {/* a record's pressing and tracklist are public catalogue data (§9, §16 #55); its grades are not, and
            toPublicItem() never carries them */}
        {isRecord(pub.mediaType) ? (
          <RecordDetails details={pub.details} publicPage />
        ) : Object.keys(pub.details).length ? (
          <div class="detail-section">
            <p class="eyebrow">{t('share.details')}</p>
            <DetailsList details={pub.details} />
          </div>
        ) : null}
        {pub.reviews?.length ? (
          <div class="detail-section">
            <p class="eyebrow">{t('share.ratings_reviews')}</p>
            <ol class="member-reviews">
              {pub.reviews.map((r) => (
                <li>
                  {/* a display name, or unsigned: never a username */}
                  {/* every entry has a rating or words; each is signed, "A member" for someone without a display
                      name, as a connection's item page labels it */}
                  <p class="review-by">
                    <span class="reviewer">{r.by ?? t('share.a_member')}</span>
                    {r.rating ? <span class="rating">{stars(r.rating)}</span> : null}
                  </p>
                  {r.review ? <p class="prewrap">{r.review}</p> : null}
                </li>
              ))}
            </ol>
          </div>
        ) : pub.review ? (
          <div class="detail-section">
            <p class="eyebrow">{t('share.review')}</p>
            <p class="prewrap">{pub.review}</p>
          </div>
        ) : null}
        {pub.quotes?.length ? (
          <div class="detail-section">
            <p class="eyebrow">{t('share.quotes')}</p>
            <ol class="quotes">
              {pub.quotes.map((q) => (
                <li class="quote">
                  <blockquote class="quote-text prewrap">{q.text}</blockquote>
                  <p class="quote-by">
                    {/* a display name, or unsigned: never a username, never the reader's own note */}
                    <span class="reviewer">{q.by ?? t('share.a_member')}</span>
                    {q.page ? <span class="mono muted">{q.page}</span> : null}
                  </p>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
        <p class="back-link">
          <a href={`/share/${token}`}>{t('share.back_to', { name: view.name })}</a>
        </p>
      </div>
    </article>,
    { bgg: fromBgg(pub), books: bookCredit(pub, pub.details), mark: shareMark(i18n, view), preview },
  );
});

// Anything else under /share — /share itself, a trailing slash, an extra path segment — is a dead link too. Without
// this it fell past the public routes into the session middleware and answered with a login redirect.
share.all('*', (c) => shareNotFound(c));

export default share;
