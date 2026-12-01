// A share link's Year in review (ARCH.md §16 #115): the household's year counted over the items inside one link —
// the public twin of routes/yearreview.tsx, with one column and no person in it. Rendered by routes/share.tsx inside
// the share layout, in the household's language; every figure comes from shareYear() (src/db/queries), which is the
// app's own counter with the link's filter added. Nothing here links into the app.
import type { FC } from 'hono/jsx';
import type { ShareYear } from '../db/queries';
import type { StringKey } from '../i18n';
import { barPercent, outOfFive, type PlayStats } from '../lib/yearreview';
import { ProgressFill, stars } from './components';
import { mediaCount, useI18n } from './i18n';

const num = (n: number) => n.toLocaleString('en-US');
const MONTH_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

/** A half-star average as the app's page shows one: the stars for the eye, the figure out of five for everyone. */
const Rating: FC<{ halfStars: number }> = ({ halfStars }) => {
  const { t } = useI18n();
  return (
    <span class="yr-rating">
      <span class="rating" aria-hidden="true">
        {stars(Math.max(1, Math.round(halfStars)))}
      </span>{' '}
      <span class="mono">{outOfFive(halfStars)}</span>
      <span class="sr-only"> {t('share.year_out_of_5')}</span>
    </span>
  );
};

/**
 * Books finished each month, as the app draws them: bars for the eye, a table for a screen reader. This is what the
 * switch publishes that nothing else does — how many books were finished in each month — and never more than the
 * count: no day, no title against a month.
 */
const MonthChart: FC<{ months: ShareYear['stats']['months']; year: number }> = ({ months, year }) => {
  const { t } = useI18n();
  const max = Math.max(...months.map((m) => m.books));
  return (
    <figure class="yr-chart" aria-labelledby="yr-chart-cap">
      <figcaption id="yr-chart-cap" class="yr-chart-cap">
        {t('share.year_chart')}
      </figcaption>
      <div class="yr-bars" aria-hidden="true">
        {months.map((m, i) => (
          <div class="yr-month">
            <span class="yr-n">{m.books ? m.books : ''}</span>
            <span class="yr-bar">
              <ProgressFill percent={barPercent(m.books, max)} rising />
            </span>
            <span class="yr-m">{t(`month.short_${MONTH_NUMBERS[i]!}` as StringKey)}</span>
          </div>
        ))}
      </div>
      {/* hidden by its wrapper: a table sizes to its content whatever its own width says, and would widen a phone */}
      <div class="sr-only">
        <table>
          <caption>{t('share.year_chart_table', { year })}</caption>
          <thead>
            <tr>
              <th scope="col">{t('share.year_month')}</th>
              <th scope="col">{t('share.year_books_label_other')}</th>
              <th scope="col">{t('share.year_pages_label')}</th>
            </tr>
          </thead>
          <tbody>
            {months.map((m, i) => (
              <tr>
                <th scope="row">{t(`month.long_${MONTH_NUMBERS[i]!}` as StringKey)}</th>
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

const PlayLog: FC<{ label: string; type: 'vinyl' | 'boardgame'; log: PlayStats; none: string; token: string }> = ({ label, type, log, none, token }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  return (
    <div class="yr-col">
      <h3>{label}</h3>
      {log.plays ? (
        <>
          <div class="stat-row">
            <div class="stat">
              <div class="stat-n">{num(log.plays)}</div>
              <div class="stat-label">{n(type === 'vinyl' ? 'share.year_spins' : 'share.year_game_plays', log.plays)}</div>
              <div class="stat-detail">{mediaCount(i18n, type, log.items)}</div>
            </div>
          </div>
          <h4>{t('share.year_most_played')}</h4>
          <ol class="yr-list">
            {log.top.map((p) => (
              <li>
                <a href={`/share/${token}/items/${p.id}`} class="yr-name">
                  {p.title}
                </a>
                <span class="yr-count">{p.plays === 1 ? t('share.played_once') : t('share.played_times', { count: num(p.plays) })}</span>
              </li>
            ))}
          </ol>
        </>
      ) : (
        <p class="muted">{none}</p>
      )}
    </div>
  );
};

/** The links to each year the link has anything for; the one shown says so to a screen reader. */
export const YearLinks: FC<{ token: string; years: number[]; shown: number | null }> = ({ token, years, shown }) =>
  years.length ? (
    <nav class="share-years" aria-label={useI18n().t('share.year_pick')}>
      {years.map((y) => (
        <a href={`/share/${token}/year/${y}`} aria-current={y === shown ? 'page' : undefined}>
          {y}
        </a>
      ))}
    </nav>
  ) : null;

export const ShareYearBody: FC<{ review: ShareYear; token: string }> = ({ review, token }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const { year, stats: s, plays, goals } = review;
  const unmeasured = s.books - s.withLength;
  const sameBook = s.longest && s.shortest && s.longest.id === s.shortest.id;
  const anyPlays = plays.vinyl.plays > 0 || plays.boardgame.plays > 0;
  return (
    <>
      <YearLinks token={token} years={review.years} shown={year} />
      {/* what was counted, so nobody reads it as the whole household's year */}
      <p class="muted yr-intro">{t('share.year_scope')}</p>

      <section class="yr-section" aria-labelledby="yr-books">
        <h2 class="eyebrow" id="yr-books">
          {t('share.year_books_pages')} · {year}
        </h2>
        {s.books ? (
          <div class="yr-pair yr-solo">
            <div class="yr-col">
              <div class="stat-row">
                <div class="stat">
                  <div class="stat-n">{num(s.books)}</div>
                  <div class="stat-label">{n('share.year_books_label', s.books)}</div>
                </div>
                <div class="stat">
                  <div class="stat-n">{num(s.pages)}</div>
                  <div class="stat-label">{t('share.year_pages_label')}</div>
                  {unmeasured ? <div class="stat-detail">{n('share.year_no_length', unmeasured)}</div> : null}
                </div>
              </div>
              <MonthChart months={s.months} year={year} />
            </div>
          </div>
        ) : (
          <p class="muted">{t('share.year_no_books', { year })}</p>
        )}
      </section>

      {s.books ? (
        <section class="yr-section" aria-labelledby="yr-authors">
          <h2 class="eyebrow" id="yr-authors">
            {t('share.year_authors_tags')}
          </h2>
          <div class="yr-pair">
            <div class="yr-col">
              <h3>{t('share.year_authors')}</h3>
              {s.authors.length ? (
                <ol class="yr-list">
                  {s.authors.map((a) => (
                    <li>
                      <span class="yr-name">{a.name}</span>
                      <span class="yr-count">
                        {mediaCount(i18n, 'book', a.books)}
                        {a.finishes > a.books ? ` · ${n('share.year_finishes', a.finishes)}` : ''}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p class="muted">—</p>
              )}
            </div>
            <div class="yr-col">
              <h3>{t('share.year_tags')}</h3>
              {s.tags.length ? (
                <ol class="yr-list">
                  {s.tags.map((tag) => (
                    <li>
                      {/* text, as a shared item's page shows its tags: there is no public tag page to link to */}
                      <span class="tag yr-name">{tag.name}</span>
                      <span class="yr-count">{mediaCount(i18n, 'book', tag.books)}</span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p class="muted">—</p>
              )}
            </div>
          </div>
        </section>
      ) : null}

      {s.books ? (
        <section class="yr-section" aria-labelledby="yr-ratings">
          <h2 class="eyebrow" id="yr-ratings">
            {t('share.year_ratings')}
          </h2>
          <div class="yr-pair yr-solo">
            <div class="yr-col">
              {s.rating ? (
                <>
                  <h3>{t('share.year_rating')}</h3>
                  <p class="yr-average">
                    {/* the average alone: how many ratings made it says how many people rate, which no share page does */}
                    <Rating halfStars={s.rating.average} />
                  </p>
                </>
              ) : null}
              {s.topRated.length ? (
                <>
                  <h4>{t('share.year_top_rated')}</h4>
                  <ol class="yr-list">
                    {s.topRated.map((b) => (
                      <li>
                        <a href={`/share/${token}/items/${b.id}`} class="yr-name">
                          {b.title}
                        </a>
                        <Rating halfStars={b.rating} />
                      </li>
                    ))}
                  </ol>
                </>
              ) : null}
              {/* a page count each, nothing more: the fastest read is two dates, and isn't here */}
              {s.longest ? (
                <dl class="props yr-props">
                  <dt>{t('share.year_longest')}</dt>
                  <dd>
                    <a href={`/share/${token}/items/${s.longest.id}`}>{s.longest.title}</a>{' '}
                    <span class="mono muted">{n('share.year_pages', s.longest.length)}</span>
                  </dd>
                  {s.shortest && !sameBook ? (
                    <>
                      <dt>{t('share.year_shortest')}</dt>
                      <dd>
                        <a href={`/share/${token}/items/${s.shortest.id}`}>{s.shortest.title}</a>{' '}
                        <span class="mono muted">{n('share.year_pages', s.shortest.length)}</span>
                      </dd>
                    </>
                  ) : null}
                </dl>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      {anyPlays ? (
        <section class="yr-section" aria-labelledby="yr-plays">
          <h2 class="eyebrow" id="yr-plays">
            {t('share.year_plays')}
          </h2>
          <div class="yr-pair">
            <PlayLog label={t('share.year_records')} type="vinyl" log={plays.vinyl} none={t('share.year_no_records', { year })} token={token} />
            <PlayLog label={t('share.year_games')} type="boardgame" log={plays.boardgame} none={t('share.year_no_games', { year })} token={token} />
          </div>
        </section>
      ) : null}

      {goals.length ? (
        <section class="yr-section" aria-labelledby="yr-goals">
          <h2 class="eyebrow" id="yr-goals">
            {t('share.year_goals')} · {year}
          </h2>
          {/* a display name each — never a username, never a member without one — and the count their own page shows */}
          <ul class="yr-list yr-goals">
            {goals.map((g) => (
              <li>
                <span class="yr-name">{g.name}</span>
                <span class="yr-count">{t('share.year_goal', { count: num(g.count), target: num(g.target) })}</span>
              </li>
            ))}
          </ul>
          <p class="muted form-note">{t('share.year_goals_note', { year })}</p>
        </section>
      ) : null}
    </>
  );
};
