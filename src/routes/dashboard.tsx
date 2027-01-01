import { Hono } from 'hono';
import { listShares, overviewReading, pickNextRead, recentItems, shelvesWithTotals, type SavedView } from '../db/queries';
import { formatCount, formatMoney } from '../lib/money';
import type { Share } from '../db/schema';
import type { AppEnv } from '../env';
import { shareVisibility } from '../lib/share';
import { GoalMeter, ItemGrid, ReadNextCard, Stat } from '../views/components';
import { Fill, mediaCount, visibilityLabel } from '../views/i18n';
import { page, partial, todayOf } from '../views/layout';
import { ledgerDate } from '../lib/dates';
import { MAX_SHELF_NAME } from './libraries';
import { ReadingCard } from './now';

const dashboard = new Hono<AppEnv>();

/** The pick "Another" was pressed on, from `?not=` — anything but a positive id is none. */
function shownPick(raw: string | undefined): number | null {
  const id = Number(raw);
  return raw && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * The Overview — or, for htmx, just its "Read next" card (ARCH.md §16 #46): "Another" asks for `/?not=<id>`, and
 * gets a new pick without the page's other queries. One URL answers both ways, so the response varies on HX-Request.
 */
dashboard.get('/', async (c) => {
  const reader = c.get('user').id;
  const notId = shownPick(c.req.query('not'));
  c.header('Vary', 'HX-Request');
  if (c.req.header('HX-Request')) return partial(c, <ReadNextCard pick={await pickNextRead(c.env.DB, reader, notId)} />);

  const i18n = c.get('i18n');
  const { t, n } = i18n;
  const today = todayOf(c);
  const year = Number(today.slice(0, 4));
  const [{ shelves: libraries, totals, holdings, views: savedViews, loans }, recent, shares, pick, { goal, reading }] = await Promise.all([
    // the shelves and their counts, what the household paid per shelf and currency (§16 #61), the holdings by type and
    // the loans out and overdue by today, counted in SQL — one call, one pass over the items (§16 #68)
    shelvesWithTotals(c.env.DB, today),
    recentItems(c.env.DB, 12),
    listShares(c.env.DB),
    pickNextRead(c.env.DB, reader, notId),
    // the signed-in member's own goal for this year (§16 #49), its count worked out in it, and the books they have open
    overviewReading(c.env.DB, reader, year),
  ]);
  // the recent cards' "Lent" and "Wanted" badges, as on a shelf (§16 #53) — they came with the items
  const onLoanIds = new Set(recent.filter((i) => i.onLoan).map((i) => i.id));
  const wantedIds = new Set(recent.filter((i) => i.wanted).map((i) => i.id));
  const anyPaid = [...totals.shelves.values()].some((t) => t.paid.length > 0);
  /** A shelf's paid totals, one per currency — the household's first; never added across currencies. */
  const paidCell = (id: number) =>
    [...(totals.shelves.get(id)?.paid ?? [])]
      .sort((a, b) => (a.currency === totals.currency ? -1 : b.currency === totals.currency ? 1 : a.currency.localeCompare(b.currency)))
      .map((t) => formatMoney(t.total, t.currency))
      .join(' · ');
  const sharesByLibrary = new Map<number | null, Share[]>();
  // every shelf's saved views (§16 #81), listed under its name — read in the shelves' batch
  const viewsByLibrary = new Map<number, SavedView[]>();
  for (const v of savedViews) viewsByLibrary.set(v.libraryId, [...(viewsByLibrary.get(v.libraryId) ?? []), v]);
  for (const v of shares) sharesByLibrary.set(v.libraryId, [...(sharesByLibrary.get(v.libraryId) ?? []), v]);
  const owned = holdings.reduce((n, h) => n + h.owned, 0);
  const notOwned = holdings.reduce((n, h) => n + h.notOwned, 0);
  // "Read next" is for books: a catalog without any leaves it off, rather than saying there's nothing to read
  const books = holdings.find((h) => h.mediaType === 'book');
  const hasBooks = !!books && books.owned + books.notOwned > 0;
  // "What should we play tonight?" (§16 #60) is for games in the collection: linked once there is one, at no D1 cost
  const gamesOwned = holdings.find((h) => h.mediaType === 'boardgame')?.owned ?? 0;
  // and "What should we spin tonight?" (§16 #107) for its records, from the same rows
  const recordsOwned = holdings.find((h) => h.mediaType === 'vinyl')?.owned ?? 0;
  const typeLine = (pick: (h: (typeof holdings)[number]) => number) =>
    holdings
      .filter((h) => pick(h) > 0)
      .map((h) => mediaCount(i18n, h.mediaType, pick(h)))
      .join(' · ');

  // one shelf: its own page, filtered; more: the list across them all (§16 #137)
  const holdingHref = (owned: '1' | '0') => (libraries.length === 1 ? `/libraries/${libraries[0]!.id}?owned=${owned}` : `/items?owned=${owned}`);
  const tonight = gamesOwned > 0 || recordsOwned > 0;
  const readNext = hasBooks ? (
    <section aria-labelledby="read-next-head">
      <p class="eyebrow" id="read-next-head">
        {t('overview.read_next')}
      </p>
      <div id="read-next" aria-live="polite">
        <ReadNextCard pick={pick} />
      </div>
    </section>
  ) : null;

  return page(
    c,
    t('overview.title'),
    <>
      <div class="page-head">
        <h1>{t('overview.title')}</h1>
        <div class="page-actions">
          <a href="/add" class="btn btn-primary">
            {t('nav.add')}
          </a>
        </div>
      </div>

      <form method="get" action="/search" role="search">
        <input type="search" name="q" placeholder={t('overview.search_placeholder')} aria-label={t('overview.search')} />
      </form>

      <section>
        <div class="stat-row">
          {/* each count opens what it counted (§16 #137): a holding its shelf, filtered — with more than one shelf, the
              shelves' table below, where each has its own count — and the loans the Loans page */}
          <Stat n={owned} label={t('overview.owned')} detail={typeLine((h) => h.owned)} href={holdingHref('1')} />
          {notOwned > 0 ? <Stat n={notOwned} label={t('overview.not_owned')} detail={typeLine((h) => h.notOwned)} href={holdingHref('0')} /> : null}
          <Stat n={libraries.length} label={t('overview.shelves')} href="#shelves" />
          <Stat n={loans.open} label={t('overview.on_loan')} href="/loans" />
          <Stat n={loans.overdue} label={t('overview.overdue')} warn={loans.overdue > 0} href="/loans" />
        </div>
      </section>

      {/* what you are in the middle of comes first, then the shelves; what isn't there yet waits further down (§16 #132) */}
      {reading.length ? (
        <section aria-labelledby="reading-now-head">
          {/* these are the viewer's own; the heading opens the household's (§16 #137) */}
          <p class="eyebrow" id="reading-now-head">
            <a href="/now">{t('now.reading')}</a>
          </p>
          <ul class="now-list">
            {reading.map((r) => (
              <ReadingCard read={r} me={reader} people={[]} back="home" />
            ))}
          </ul>
        </section>
      ) : null}

      {goal ? (
        <section class="goal" id="goal">
          <p class="eyebrow">{t('overview.goal', { year })}</p>
          <GoalMeter count={goal.count} target={goal.target} year={year} today={today} />
          <a href="/goals" class="goal-edit">
            {t('overview.change_goal')}
          </a>
        </section>
      ) : null}

      {reading.length ? null : readNext}

      <section id="shelves">
        <p class="eyebrow">{t('overview.shelves')}</p>
        {libraries.length ? (
          <div class="data-table">
            <table>
              <thead>
                <tr>
                  <th>{t('overview.shelf')}</th>
                  <th>{t('overview.items')}</th>
                  <th>{t('overview.visibility')}</th>
                  {anyPaid ? <th class="num">{t('overview.paid')}</th> : null}
                  <th class="hide-sm">{t('overview.created')}</th>
                </tr>
              </thead>
              <tbody>
                {libraries.map((l) => {
                  const visibility = shareVisibility(sharesByLibrary.get(l.id) ?? []);
                  return (
                    <tr>
                      <td>
                        <a href={`/libraries/${l.id}`} class="shelf-link">
                          <strong>{l.name}</strong>
                        </a>
                        {viewsByLibrary.get(l.id)?.length ? (
                          <span class="shelf-views">
                            {viewsByLibrary.get(l.id)!.map((v) => (
                              <a href={`/libraries/${l.id}?saved=${v.id}`} class="pill">
                                {v.name}
                              </a>
                            ))}
                          </span>
                        ) : null}
                      </td>
                      <td class="num">
                        <a href={`/libraries/${l.id}`}>{formatCount(l.itemCount)}</a>
                      </td>
                      <td>
                        {/* an admin's opens where links are managed; a member can't go there, so theirs stays a label */}
                        {c.get('user').role === 'admin' ? (
                          <a href="/shares" class={visibility.kind === 'private' ? 'pill' : 'pill shared'}>
                            {visibilityLabel(i18n, visibility)}
                          </a>
                        ) : (
                          <span class={visibility.kind === 'private' ? 'pill' : 'pill shared'}>{visibilityLabel(i18n, visibility)}</span>
                        )}
                      </td>
                      {anyPaid ? <td class="num money-cell">{paidCell(l.id) || '—'}</td> : null}
                      <td class="date hide-sm">{ledgerDate(l.createdAt)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        <details>
          <summary>{t('overview.new_shelf')}</summary>
          <form method="post" action="/libraries" class="inline-form">
            <input name="name" placeholder={t('overview.shelf_name_placeholder')} aria-label={t('overview.shelf_name')} maxlength={MAX_SHELF_NAME} required />
            <button type="submit">{t('overview.create_shelf')}</button>
          </form>
        </details>
      </section>

      {reading.length ? readNext : null}

      {loans.open ? (
        <section>
          <p class="eyebrow">{t('overview.circulation')}</p>
          <p>
            {n('overview.items_out', loans.open, { count: formatCount(loans.open) })}
            {loans.overdue ? (
              <>
                {' · '}
                <a href="/loans" class="error">
                  {t('overview.overdue_count', { count: formatCount(loans.overdue) })}
                </a>
              </>
            ) : null}
            {' — '}
            <a href="/loans">{t('overview.manage_loans')}</a>
          </p>
        </section>
      ) : null}

      {tonight || (hasBooks && !goal) ? (
        <section class="overview-lines">
          {gamesOwned > 0 ? (
            <p>
              <a href="/play">{t('overview.play_tonight')}</a>{' '}
              <span class="muted">{gamesOwned === 1 ? t('overview.one_game') : t('overview.pick_games', { count: gamesOwned })}</span>
            </p>
          ) : null}
          {recordsOwned > 0 ? (
            <p>
              <a href="/spin">{t('overview.spin_tonight')}</a>{' '}
              <span class="muted">{recordsOwned === 1 ? t('overview.one_record') : t('overview.pick_records', { count: recordsOwned })}</span>
            </p>
          ) : null}
          {hasBooks && !goal ? (
            <p class="muted" id="goal">
              <Fill text={t('overview.no_goal', { year })} with={{ setOne: <a href="/goals">{t('overview.set_one')}</a> }} />
            </p>
          ) : null}
        </section>
      ) : null}

      <section>
        <p class="eyebrow">{t('overview.recent')}</p>
        {recent.length ? (
          <ItemGrid items={recent} onLoanIds={onLoanIds} wantedIds={wantedIds} />
        ) : (
          <p class="muted">{t('overview.empty')}</p>
        )}
      </section>
    </>,
    libraries, // the sidebar's list too: read above, in this request (§16 #68)
  );
});

export default dashboard;
