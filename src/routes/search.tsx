import { Hono } from 'hono';
import { listLibraries, listPeople, searchItems, shelfFlags } from '../db/queries';
import type { AppEnv } from '../env';
import { ItemTable } from '../views/components';
import { BulkBar, BulkNotice } from '../views/bulk';
import { Fill } from '../views/i18n';
import { page } from '../views/layout';
import { parseReadBy, readByValue, ReadByMenu } from './libraries';

const search = new Hono<AppEnv>();

/** The most results one search shows, best matches first. */
const SEARCH_LIMIT = 50;

search.get('/search', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  const user = c.get('user');
  // "Read by", as on a shelf (§16 #43) — narrowed inside the search itself, so it still finds up to 50
  const people = await listPeople(c.env.DB);
  const reader = parseReadBy(c.req.query('readBy'), user.id, people);
  const readBy = reader ? readByValue(c.req.query('readBy')) : ''; // as the menu writes it, so the menu shows it selected
  const items = q ? await searchItems(c.env.DB, q, SEARCH_LIMIT, reader) : [];
  // a full page is the cap, not the count: there may be more, so the heading says "best" and a line says how to narrow it
  const capped = items.length >= SEARCH_LIMIT;
  // the Shelf column, and bulk edit's "Move to shelf" and its notice (§16 #47) — and then the sidebar's list too (§16 #68)
  const listed = items.length > 0 || !!c.req.query('bulk');
  const [{ onLoan: onLoanIds, wanted: wantedIds, borrowed: borrowedIds }, libs] = await Promise.all([
    shelfFlags(c.env.DB, items.map((i) => i.id)), // loans and the "Wanted" badge (§16 #53), one call
    listed ? listLibraries(c.env.DB) : Promise.resolve([]),
  ]);
  const libraryNames = new Map(libs.map((l) => [l.id, l.name]));
  // where a bulk action comes back to: this search, as it was asked
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  if (readBy) params.set('readBy', readBy);
  const qs = params.toString();
  const back = `/search${qs ? `?${qs}` : ''}`;

  const { t, n } = c.get('i18n');
  return page(
    c,
    q ? t('search.title_for', { q }) : t('nav.search'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.search')}</h1>
          {q ? (
            <span class="sub">
              {capped ? t('search.sub_best', { count: items.length, q: q.toUpperCase() }) : n('search.sub', items.length, { q: q.toUpperCase() })}
            </span>
          ) : (
            <span class="sub">{t('search.sub_covers')}</span>
          )}
        </div>
      </div>
      <BulkNotice query={c.req.query()} libraries={libs} />
      <form method="get" action="/search" role="search" class={people.length > 1 ? 'search-by-reader' : undefined}>
        {/* eslint-disable-next-line no-restricted-syntax -- this page is a search box: typing is why you came */}
        <input type="search" name="q" value={q} placeholder={t('search.placeholder')} aria-label={t('search.label')} aria-describedby="search-help" autofocus />
        {people.length > 1 || reader ? (
          <>
            <ReadByMenu value={readBy} me={user.id} people={people} />
            {/* the form's own action: a plain submit */}
            <button type="submit">{t('add.search')}</button>
          </>
        ) : null}
      </form>
      <p class="muted form-note search-help" id="search-help">
        {/* the operators, and the values they take, are what the search reads: the same in every language */}
        <Fill
          text={t('search.help')}
          with={{
            author: <code>author:</code>,
            title: <code>title:</code>,
            tag: <code>tag:</code>,
            status: <code>status:</code>,
            statuses: 'unread, reading, read, abandoned',
            year: <code>year:</code>,
            lang: <code>lang:</code>,
            type: <code>type:</code>,
            types: 'book, game, record',
            phrase: <code>author:"le guin"</code>,
            alone: <code>tag:fantasy status:unread</code>,
          }}
        />
      </p>
      {q ? (
        items.length ? (
          <>
            <ItemTable items={items} onLoanIds={onLoanIds} wantedIds={wantedIds} borrowedIds={borrowedIds} libraryNames={libraryNames} selectable />
            {capped ? (
              <p class="muted form-note">{t('search.capped', { count: SEARCH_LIMIT })}</p>
            ) : null}
            <BulkBar back={back} admin={user.role === 'admin'} libraries={libs} />
          </>
        ) : (
          <p class="muted">{t('search.none', { q })}</p>
        )
      ) : null}
    </>,
    listed ? libs : undefined,
  );
});

export default search;
