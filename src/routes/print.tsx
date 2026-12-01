// Things printed on paper (ARCH.md §16 #110): an item's catalogue card, a shelf page's cards on a sheet, and a sheet
// of "Ex libris" bookplates. Each is an ordinary signed-in page — a preview and a Print button — that app.css's
// `@media print` strips to the sheet alone, black on white whatever the theme. What a card may carry is
// toCatalogueCard()'s whitelist (src/lib/cards.ts): where the item is kept, yes — these are the household's own
// pages — but never notes, money, condition, loans or reads, since a card stays in a book that gets lent.
import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { getFederationSettings } from '../db/federation';
import { getItem, getLibrary, getSeries, seriesForIds, tagsForItem, tagsForItems } from '../db/queries';
import type { AppEnv } from '../env';
import { MAX_PLATE_TEXT, PLATES_PER_SHEET, plateText, platesPerSheet, toCatalogueCard, type CatalogueCard } from '../lib/cards';
import { formatCount } from '../lib/money';
import { accNo, Pagination } from '../views/components';
import { mediaLabel, useI18n } from '../views/i18n';
import { page } from '../views/layout';
import { shelfListing, shelfQueryString } from './libraries';

/** The Print button — shown only where a script can press it (html.js) — and what to do without it. */
const PrintBar: FC = () => {
  const { t } = useI18n();
  return (
    <p class="print-bar no-print">
      <button type="button" class="print-button" data-print>
        {t('print.print')}
      </button>
      <span class="muted">{t('print.hint')}</span>
    </p>
  );
};

/** One catalogue card: the registrar's number and what the thing is, then where it lives. */
const Card: FC<{ card: CatalogueCard }> = ({ card }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const imprint = [card.publisher, card.year].filter(Boolean).join(', ');
  const form = [mediaLabel(i18n, card.mediaType), ...card.formats].join(' · ');
  const row = (label: string, value: string | null) =>
    value ? (
      <>
        <dt>{label}</dt>
        <dd>{value}</dd>
      </>
    ) : null;
  return (
    <article class="cat-card">
      <p class="cat-head">
        <span class="cat-acc">{accNo(card.id)}</span>
        <span class="cat-form">{form}</span>
      </p>
      {card.creators ? <p class="cat-creators">{card.creators}</p> : null}
      <h2 class="cat-title">{card.title}</h2>
      {imprint ? <p class="cat-imprint">{imprint}</p> : null}
      <dl class="cat-props">
        {row(t('card.series'), card.series ? (card.series.number ? `${card.series.name} · ${card.series.number}` : card.series.name) : null)}
        {row(t('card.isbn'), card.isbn)}
        {row(card.mediaType === 'book' && !card.isbn ? t('card.isbn') : t('card.barcode'), card.barcode)}
        {row(t('card.tags'), card.tags.length ? card.tags.join(' · ') : null)}
        {row(t('card.shelf'), card.shelf)}
        {row(t('card.location'), card.location)}
      </dl>
    </article>
  );
};

const print = new Hono<AppEnv>();

print.get('/items/:id/card', async (c) => {
  const id = Number(c.req.param('id'));
  const item = Number.isSafeInteger(id) ? await getItem(c.env.DB, id) : null;
  if (!item) return c.notFound();
  const [lib, tags, series] = await Promise.all([
    getLibrary(c.env.DB, item.libraryId),
    tagsForItem(c.env.DB, id),
    item.seriesId !== null ? getSeries(c.env.DB, item.seriesId) : null,
  ]);
  const { t } = c.get('i18n');
  return page(
    c,
    `${t('card.title')} · ${item.title}`,
    <>
      <div class="page-head no-print">
        <div>
          <h1>{t('card.title')}</h1>
          <span class="sub mono">{accNo(item.id)}</span>
        </div>
        <div class="page-actions">
          <a href={`/items/${item.id}`} class="btn">
            {t('card.back_item')}
          </a>
        </div>
      </div>
      <PrintBar />
      <div class="print-sheet card-single">
        <Card card={toCatalogueCard(item, { shelf: lib?.name, series, tags })} />
      </div>
      <p class="muted no-print">{t('card.what')}</p>
    </>,
  );
});

/** The cards of one page of a shelf, as the shelf's own address lists it: the same filters, sort, saved view and page. */
print.get('/libraries/:id/cards', async (c) => {
  const id = Number(c.req.param('id'));
  const listing = Number.isSafeInteger(id) ? await shelfListing(c, id) : null;
  if (!listing) return c.notFound();
  const { lib, shelves, items, total, current, pages, active, q } = listing;
  const [tagsMap, seriesMap] = await Promise.all([
    tagsForItems(c.env.DB, items.map((i) => i.id)),
    seriesForIds(c.env.DB, items.map((i) => i.seriesId)),
  ]);
  const cards = items.map((item) =>
    toCatalogueCard(item, { shelf: lib.name, series: item.seriesId !== null ? seriesMap.get(item.seriesId) : null, tags: tagsMap.get(item.id) }),
  );
  // the shelf's own address: where "Back to the shelf" goes, and what a page of cards is reached by. The view the
  // shelf was in (covers or spines) rides along, so Back returns to it; the cards themselves are the same in any.
  const viewQ = c.req.query('view');
  const view = viewQ === 'grid' || viewQ === 'spines' ? viewQ : null;
  const href = (path: string, p: number) => {
    const params = new URLSearchParams(active ? `saved=${active.id}` : shelfQueryString(q));
    if (view) params.set('view', view);
    if (p > 1) params.set('page', String(p));
    const qs = params.toString();
    return `/libraries/${id}${path}${qs ? `?${qs}` : ''}`;
  };
  const { t, n } = c.get('i18n');
  return page(
    c,
    `${t('cards.title')} · ${lib.name}`,
    <>
      <div class="page-head no-print">
        <div>
          <h1>{t('cards.title')}</h1>
          <span class="sub">
            {lib.name.toUpperCase()} · {n('cards.sub', cards.length, { count: formatCount(cards.length), total: formatCount(total) })}
          </span>
        </div>
        <div class="page-actions">
          <a href={href('', current)} class="btn">
            {t('cards.back_shelf')}
          </a>
        </div>
      </div>
      {cards.length ? (
        <>
          <PrintBar />
          <div class="print-sheet card-sheet">
            {cards.map((card) => (
              <Card card={card} />
            ))}
          </div>
          <p class="muted no-print">{t('card.what')}</p>
        </>
      ) : (
        <p class="muted">{t('cards.none')}</p>
      )}
      <div class="no-print">
        <Pagination page={current} pages={pages} makeHref={(p) => href('/cards', p)} />
      </div>
    </>,
    shelves, // the sidebar's list too (§16 #68)
  );
});

/**
 * A sheet of bookplates. The name on them is the household's as its connections know it, when it has one; whatever
 * is typed in the box replaces it for this sheet — a GET parameter, rendered as text, stored nowhere. With neither,
 * the plate leaves a ruled line to sign.
 */
print.get('/bookplates', async (c) => {
  const typed = plateText(c.req.query('text'));
  const per = platesPerSheet(c.req.query('per'));
  // the household's name is cut as a typed line is: by characters, never through one
  const name = typed ?? plateText((await getFederationSettings(c.env.DB))?.householdName) ?? '';
  const { t } = c.get('i18n');
  const plate = (hidden: boolean) => (
    // one plate is read out; its copies are the same words over again
    <div class="plate" aria-hidden={hidden ? 'true' : undefined}>
      <span class="plate-ex">{t('bookplates.ex_libris')}</span>
      {name ? <span class="plate-name">{name}</span> : <span class="plate-line"></span>}
      <span class="plate-no">№</span>
    </div>
  );
  return page(
    c,
    t('bookplates.title'),
    <>
      <div class="page-head no-print">
        <div>
          <h1>{t('bookplates.title')}</h1>
          <span class="sub">{t('bookplates.sub', { count: per })}</span>
        </div>
      </div>
      <form method="get" action="/bookplates" class="toolbar plate-form no-print">
        <label class="filter-field">
          <span>{t('bookplates.text_label')}</span>
          <input name="text" value={name} maxlength={MAX_PLATE_TEXT} autocomplete="off" aria-describedby="plate-text-help" />
        </label>
        <label class="filter-field">
          <span>{t('bookplates.per_label')}</span>
          <select name="per">
            {PLATES_PER_SHEET.map((count) => (
              <option value={String(count)} selected={count === per}>
                {count}
              </option>
            ))}
          </select>
        </label>
        <button type="submit" class="btn">
          {t('bookplates.apply')}
        </button>
        <small class="muted" id="plate-text-help">
          {t('bookplates.text_help')}
        </small>
      </form>
      <PrintBar />
      <div class={`print-sheet plate-sheet plates-${per}`}>{Array.from({ length: per }, (_, i) => plate(i > 0))}</div>
    </>,
  );
});

export default print;
