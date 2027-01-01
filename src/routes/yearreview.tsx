// Year in review (ARCH.md §16 #59): a year of books finished, pages, authors, tags, ratings and highlights — the
// signed-in member's own beside the household's — and the household's plays of records and games. Inside the app only:
// it sits behind the session like every page after it in src/index.ts, share pages and connections have no route to it,
// and nothing here goes through toPublicItem() or toConnectionItem(). Everything on the page is one D1 batch.
import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { yearInReview } from '../db/queries';
import type { AppEnv } from '../env';
import type { PluralKey, StringKey, Translator } from '../i18n';
import {
  barPercent,
  outOfFive,
  parseYear,
  pickerYears,
  soloYear,
  yearHasData,
  type PlayStats,
  type YearReview,
  type YearStats,
} from '../lib/yearreview';
import { ProgressFill, stars } from '../views/components';
import { useI18n } from '../views/i18n';
import { page, todayOf } from '../views/layout';

const yearReview = new Hono<AppEnv>();

const num = (count: number) => count.toLocaleString('en-US');
/** A count and its noun, the number grouped as every figure here is: "1,234 books". */
const counted = (i18n: Translator, key: PluralKey, count: number) => i18n.n(key, count, { count: num(count) });

type Column = { key: 'mine' | 'household'; label: string; stats: YearStats };

/** Books finished each month as bars — drawn for the eye, hidden from assistive tech, which reads the table instead. */
const MonthChart: FC<{ col: Column; year: number }> = ({ col, year }) => {
  const { t } = useI18n();
  const max = Math.max(...col.stats.months.map((m) => m.books));
  const cap = `yr-chart-${col.key}`;
  return (
    <figure class="yr-chart" aria-labelledby={cap}>
      <figcaption id={cap} class="yr-chart-cap">
        {t('share.year_chart')}
      </figcaption>
      <div class="yr-bars" aria-hidden="true">
        {col.stats.months.map((m, i) => (
          <div class="yr-month">
            <span class="yr-n">{m.books ? m.books : ''}</span>
            <span class="yr-bar">
              <ProgressFill percent={barPercent(m.books, max)} rising />
            </span>
            <span class="yr-m">{t(`month.short_${i + 1}` as StringKey)}</span>
          </div>
        ))}
      </div>
      {/* hidden by its wrapper: a table sizes to its content whatever its own width says, and would widen a phone */}
      <div class="sr-only">
        <table>
          <caption>{t('year.chart_table', { who: col.label, year })}</caption>
          <thead>
            <tr>
              <th scope="col">{t('share.year_month')}</th>
              <th scope="col">{t('share.year_books_label_other')}</th>
              <th scope="col">{t('share.year_pages_label')}</th>
            </tr>
          </thead>
          <tbody>
            {col.stats.months.map((m, i) => (
              <tr>
                <th scope="row">{t(`month.long_${i + 1}` as StringKey)}</th>
                <td>{m.books}</td>
                <td>{m.pages}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
};

const nobody = ({ t }: Translator, col: Column, year: number) => t(col.key === 'mine' ? 'year.none_yours' : 'year.none_household', { year });

const BooksAndPages: FC<{ col: Column; year: number }> = ({ col, year }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const s = col.stats;
  if (!s.books) return <p class="muted">{nobody(i18n, col, year)}</p>;
  const unmeasured = s.books - s.withLength;
  return (
    <>
      <div class="stat-row">
        <div class="stat">
          <div class="stat-n">{num(s.books)}</div>
          <div class="stat-label">{n('share.year_books_label', s.books)}</div>
        </div>
        <div class="stat">
          <div class="stat-n">{num(s.pages)}</div>
          <div class="stat-label">{t('share.year_pages_label')}</div>
          {unmeasured ? <div class="stat-detail">{counted(i18n, 'share.year_no_length', unmeasured)}</div> : null}
        </div>
      </div>
      <MonthChart col={col} year={year} />
    </>
  );
};

const AuthorsAndTags: FC<{ col: Column; year: number }> = ({ col, year }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const s = col.stats;
  if (!s.books) return <p class="muted">{nobody(i18n, col, year)}</p>;
  return (
    <>
      <h4>{t('share.year_authors')}</h4>
      {s.authors.length ? (
        <ol class="yr-list">
          {s.authors.map((a) => (
            <li>
              <a href={`/creators/${encodeURIComponent(a.name)}`} class="yr-name">
                {a.name}
              </a>
              <span class="yr-count">
                {counted(i18n, 'media.book_count', a.books)}
                {a.finishes > a.books ? ` · ${counted(i18n, 'share.year_finishes', a.finishes)}` : ''}
              </span>
            </li>
          ))}
        </ol>
      ) : (
        <p class="muted">{t('year.no_authors')}</p>
      )}
      <h4>{t('share.year_tags')}</h4>
      {s.tags.length ? (
        <ol class="yr-list">
          {s.tags.map((tag) => (
            <li>
              <a href={`/tags/${encodeURIComponent(tag.name)}`} class="tag yr-name">
                {tag.name}
              </a>
              <span class="yr-count">{counted(i18n, 'media.book_count', tag.books)}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p class="muted">{t('year.no_tags')}</p>
      )}
    </>
  );
};

const Rating: FC<{ halfStars: number }> = ({ halfStars }) => (
  <span class="yr-rating">
    <span class="rating" aria-hidden="true">
      {stars(Math.max(1, Math.round(halfStars)))}
    </span>{' '}
    <span class="mono">{outOfFive(halfStars)}</span>
    <span class="sr-only"> {useI18n().t('share.year_out_of_5')}</span>
  </span>
);

const Highlights: FC<{ col: Column; year: number }> = ({ col, year }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const s = col.stats;
  if (!s.books) return <p class="muted">{nobody(i18n, col, year)}</p>;
  const sameBook = s.longest && s.shortest && s.longest.id === s.shortest.id;
  return (
    <>
      <h4>{t('share.year_rating')}</h4>
      {s.rating ? (
        <p class="yr-average">
          <Rating halfStars={s.rating.average} /> <span class="muted mono">{counted(i18n, 'year.from_ratings', s.rating.count)}</span>
        </p>
      ) : (
        <p class="muted">{t(col.key === 'mine' ? 'year.unrated_yours' : 'year.unrated_household')}</p>
      )}
      {s.topRated.length ? (
        <>
          <h4>{t('share.year_top_rated')}</h4>
          <ol class="yr-list">
            {s.topRated.map((b) => (
              <li>
                <a href={`/items/${b.id}`} class="yr-name">
                  {b.title}
                </a>
                <Rating halfStars={b.rating} />
              </li>
            ))}
          </ol>
        </>
      ) : null}
      <dl class="props yr-props">
        <dt>{t('share.year_longest')}</dt>
        <dd>
          {s.longest ? (
            <>
              <a href={`/items/${s.longest.id}`}>{s.longest.title}</a>
              <span class="mono muted">{counted(i18n, 'share.year_pages', s.longest.length)}</span>
            </>
          ) : (
            <span class="muted">{t('year.no_length')}</span>
          )}
        </dd>
        <dt>{t('share.year_shortest')}</dt>
        <dd>
          {s.shortest && !sameBook ? (
            <>
              <a href={`/items/${s.shortest.id}`}>{s.shortest.title}</a>
              <span class="mono muted">{counted(i18n, 'share.year_pages', s.shortest.length)}</span>
            </>
          ) : (
            <span class="muted">{t(sameBook ? 'year.same_book' : 'year.no_length')}</span>
          )}
        </dd>
        <dt>{t('year.fastest')}</dt>
        <dd>
          {s.fastest ? (
            <>
              <a href={`/items/${s.fastest.id}`}>{s.fastest.title}</a>
              <span class="mono muted">{n('year.in_days', s.fastest.days)}</span>
            </>
          ) : (
            <span class="muted">{t('year.no_fastest')}</span>
          )}
        </dd>
      </dl>
    </>
  );
};

/** What each log is called: its things counted, its plays, and the line for a year with none. */
const PLAY_LOGS = {
  vinyl: { label: 'share.year_records', items: 'names.records', plays: 'share.year_spins', none: 'share.year_no_records' },
  boardgame: { label: 'share.year_games', items: 'names.games', plays: 'share.year_game_plays', none: 'share.year_no_games' },
} as const satisfies Record<string, { label: StringKey; items: PluralKey; plays: PluralKey; none: StringKey }>;

const PlayLog: FC<{ type: keyof typeof PLAY_LOGS; log: PlayStats; year: number }> = ({ type, log, year }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const words = PLAY_LOGS[type];
  return (
    <div class="yr-col">
      <h3>{t(words.label)}</h3>
      {log.plays ? (
        <>
          <div class="stat-row">
            <div class="stat">
              <div class="stat-n">{num(log.plays)}</div>
              <div class="stat-label">{n(words.plays, log.plays)}</div>
              <div class="stat-detail">{counted(i18n, words.items, log.items)}</div>
            </div>
          </div>
          <h4>{t('share.year_most_played')}</h4>
          <ol class="yr-list">
            {log.top.map((p) => (
              <li>
                <a href={`/items/${p.id}`} class="yr-name">
                  {p.title}
                </a>
                <span class="yr-count">{p.plays === 1 ? t('share.played_once') : t('share.played_times', { count: num(p.plays) })}</span>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p class="muted">{t(words.none, { year })}</p>
      )}
    </div>
  );
};

/** One of the reading sections: the member's column beside the household's (or alone, when they would be the same). */
const Pair: FC<{ id: string; title: string; cols: Column[]; year: number; body: FC<{ col: Column; year: number }> }> = ({
  id,
  title,
  cols,
  year,
  body: Body,
}) => (
  <section class="yr-section" aria-labelledby={id}>
    <h2 class="eyebrow" id={id}>
      {title}
    </h2>
    <div class={cols.length > 1 ? 'yr-pair' : 'yr-pair yr-solo'}>
      {cols.map((col) => (
        <div class="yr-col">
          <h3>{col.label}</h3>
          <Body col={col} year={year} />
        </div>
      ))}
    </div>
  </section>
);

const YearPage: FC<{ review: YearReview; today: string }> = ({ review, today }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const { year } = review;
  const current = Number(today.slice(0, 4));
  const solo = soloYear(review);
  const cols: Column[] = [{ key: 'mine', label: t('now.you'), stats: review.mine }];
  if (!solo) cols.push({ key: 'household', label: t('year.household'), stats: review.household });
  const hasData = yearHasData(review);
  const hasReading = review.household.books > 0;
  const { undated } = review;
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.year')}</h1>
          <span class="sub">{year} · {t('year.sub')}</span>
        </div>
        <form method="get" action="/year-in-review" class="inline-form yr-picker">
          <label for="yr-year">{t('column.year')}</label>
          <select id="yr-year" name="year">
            {pickerYears(review.years, current, year).map((y) => (
              <option value={String(y)} selected={y === year}>
                {y}
              </option>
            ))}
          </select>
          <button type="submit" class="btn">
            {t('picker.show')}
          </button>
        </form>
      </div>
      {/* what the You and Household columns mean: only when there are columns to explain */}
      {hasReading ? (
        <p class="muted yr-intro">
          {t(solo ? 'year.intro_solo' : 'year.intro')}
        </p>
      ) : null}

      {!hasData ? (
        <article class="panel yr-empty">
          <p>
            {t(year > current ? 'year.empty_future' : year === current ? 'year.empty_now' : 'year.empty_past', { year })}
          </p>
        </article>
      ) : null}

      {hasReading ? (
        <>
          <Pair id="yr-books" title={t('share.year_books_pages')} cols={cols} year={year} body={BooksAndPages} />
          <Pair id="yr-authors" title={t('share.year_authors_tags')} cols={cols} year={year} body={AuthorsAndTags} />
          <Pair id="yr-ratings" title={t('year.highlights')} cols={cols} year={year} body={Highlights} />
        </>
      ) : hasData ? (
        <section class="yr-section" aria-labelledby="yr-books">
          <h2 class="eyebrow" id="yr-books">
            {t('goals.books')}
          </h2>
          <p class="muted">{t('share.year_no_books', { year })}</p>
        </section>
      ) : null}

      {hasData ? (
        <section class="yr-section" aria-labelledby="yr-plays">
          <h2 class="eyebrow" id="yr-plays">
            {t('share.year_plays')}
          </h2>
          <p class="muted form-note">{t('year.plays_note')}</p>
          <div class="yr-pair">
            <PlayLog type="vinyl" log={review.plays.vinyl} year={year} />
            <PlayLog type="boardgame" log={review.plays.boardgame} year={year} />
          </div>
        </section>
      ) : null}

      {undated.household ? (
        <p class="muted yr-undated">
          {solo && undated.mine === undated.household
            ? counted(i18n, 'year.undated', undated.household)
            : i18n.n('year.undated_both', undated.mine, { count: num(undated.mine), household: num(undated.household) })}
        </p>
      ) : null}
    </>
  );
};

yearReview.get('/year-in-review', async (c) => {
  const today = todayOf(c);
  const year = parseYear(c.req.query('year')) ?? Number(today.slice(0, 4));
  const review = await yearInReview(c.env.DB, c.get('user').id, year);
  return page(c, `${c.get('i18n').t('nav.year')} · ${year}`, <YearPage review={review} today={today} />);
});

export default yearReview;
