// "What should we spin tonight?" (ARCH.md §16 #107): the twin, for records, of "What should we play tonight?" (#60).
// The household says what it is in the mood for — a format, a tag, a decade, something not played lately — and gets
// the records that fit in random order, or one, picked for it. In the app only: no share page or connection sees this
// page, and it never calls Discogs. One handler, two renders, as /play: the whole page, or for htmx the results alone
// with the status line swapped in out of band. The list and the pick are /play's own components.
import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { recordsForTonight, type SpinChoices, type TonightRecord } from '../db/queries';
import type { AppEnv } from '../env';
import { ledgerDate } from '../lib/dates';
import { formatsOf } from '../lib/formats';
import { ENGLISH, type Translator } from '../i18n';
import { anySpinFilter, parseSpinFilters, REST_CHOICES, SPIN_FORMATS, spinFilterParams, type SpinFilters } from '../lib/spin';
import { formatName } from '../views/components';
import { useI18n } from '../views/i18n';
import { page, partial, todayOf } from '../views/layout';
import { shownPick, TonightList, TonightPick } from './play';

const spin = new Hono<AppEnv>();

/** At most this many records listed; past it the page says how many more there are, in random order anyway. */
export const SPIN_LIMIT = 60;

/** "the last month", "the last 6 months", "the last year", "the last 2 years", in the page's language. */
function restSpan(i18n: Translator, months: number): string {
  if (months === 1) return i18n.t('spin.span_month');
  if (months % 12 === 0) return months === 12 ? i18n.t('spin.span_year') : i18n.t('spin.span_years', { count: months / 12 });
  return i18n.t('spin.span_months', { count: months });
}

/** "on LP, tagged jazz, from the 1970s, not played in the last 6 months" — what was asked, as the status line says it. */
export function describeSpin(f: SpinFilters, i18n: Translator = ENGLISH): string {
  const { t } = i18n;
  const parts: string[] = [];
  if (f.format !== null) parts.push(t('spin.asked_format', { format: formatName(i18n, f.format) }));
  if (f.tag !== null) parts.push(t('spin.asked_tag', { tag: f.tag }));
  if (f.decade !== null) parts.push(t('spin.asked_decade', { decade: f.decade }));
  if (f.rest === 'never') parts.push(t('spin.asked_never'));
  else if (f.rest !== null) parts.push(t('spin.asked_rest', { span: restSpan(i18n, f.rest) }));
  return parts.join(', ');
}

/** What the page knows of a record, as a line of mono facts: the forms it is held in, its year, and its last play. */
const RecordFacts: FC<{ record: TonightRecord }> = ({ record }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const formats = formatsOf(record).map((code) => formatName(i18n, code));
  return (
    <p class="game-facts">
      {formats.length ? <span>{formats.join(' · ')}</span> : null}
      {record.year !== null ? <span>{record.year}</span> : null}
      <span class="game-last">{record.lastPlayed ? t('spin.last_played', { date: ledgerDate(record.lastPlayed) }) : t('spin.not_played')}</span>
    </p>
  );
};

type View = { picking: boolean; records: TonightRecord[]; total: number };

/** The one sentence the live region reads out after every swap: how many fit, or what was picked. */
export function spinStatusLine(view: View, f: SpinFilters, i18n: Translator = ENGLISH): string {
  const { t, n } = i18n;
  const asked = describeSpin(f, i18n);
  if (!view.total) return anySpinFilter(f) ? t('spin.none_fit_asked', { asked }) : t('spin.none_here');
  const pick = view.picking ? view.records[0] : undefined;
  if (pick) return n('spin.picked', view.total, { title: pick.title });
  return asked ? n('spin.fit_asked', view.total, { asked }) : n('spin.fit', view.total);
}

const listHref = (f: SpinFilters) => {
  const qs = spinFilterParams(f).toString();
  return `/spin${qs ? `?${qs}` : ''}`;
};

const Results: FC<{ view: View; f: SpinFilters }> = ({ view, f }) => {
  const { t } = useI18n();
  const pick = view.picking ? view.records[0] : undefined;
  if (pick) {
    return (
      <TonightPick
        pick={pick}
        action="/spin"
        params={spinFilterParams(f)}
        facts={<RecordFacts record={pick} />}
        seeAll={{ href: listHref(f), label: view.total === 1 ? t('spin.see_one') : t('tonight.see_all', { count: view.total }) }}
      />
    );
  }
  if (!view.records.length) return <p class="muted play-empty">{anySpinFilter(f) ? t('spin.none_fit_try') : t('spin.none_here')}</p>;
  return (
    <>
      <TonightList list={view.records} facts={(r) => <RecordFacts record={r} />} />
      {view.total > view.records.length ? (
        <p class="muted play-more">{t('tonight.showing', { shown: view.records.length, total: view.total })}</p>
      ) : null}
    </>
  );
};

const Filters: FC<{ f: SpinFilters; choices: SpinChoices }> = ({ f, choices }) => {
  const i18n = useI18n();
  const { t } = i18n;
  // whatever the URL asked for stays selected, even when no record here carries it any more
  const tags = f.tag !== null && !choices.tags.includes(f.tag) ? [...choices.tags, f.tag].sort() : choices.tags;
  const decades = [...new Set([...choices.decades, ...(f.decade !== null ? [f.decade] : [])])].sort((a, b) => a - b);
  const rests = [...new Set([...REST_CHOICES, ...(typeof f.rest === 'number' ? [f.rest] : [])])].sort((a, b) => a - b);
  return (
    <form method="get" action="/spin" class="play-filters" hx-get="/spin" hx-target="#play-results" hx-swap="innerHTML">
      <label>
        {t('filter.format')}
        <select name="format">
          <option value="" selected={f.format === null}>
            {t('spin.format_any')}
          </option>
          {SPIN_FORMATS.map((x) => (
            <option value={x.code} selected={f.format === x.code}>
              {formatName(i18n, x.code)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('spin.tag')}
        <select name="tag">
          <option value="" selected={f.tag === null}>
            {t('spin.tag_any')}
          </option>
          {tags.map((tag) => (
            <option value={tag} selected={f.tag === tag}>
              {tag}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('spin.decade')}
        <select name="decade">
          <option value="" selected={f.decade === null}>
            {t('spin.decade_any')}
          </option>
          {decades.map((d) => (
            <option value={String(d)} selected={f.decade === d}>
              {t('spin.decade_option', { decade: d })}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('spin.rest')}
        <select name="rest">
          <option value="" selected={f.rest === null}>
            {t('spin.rest_any')}
          </option>
          {rests.map((m) => (
            <option value={String(m)} selected={f.rest === m}>
              {t('spin.rest_option', { span: restSpan(i18n, m) })}
            </option>
          ))}
          <option value="never" selected={f.rest === 'never'}>
            {t('spin.rest_never')}
          </option>
        </select>
      </label>
      <div class="play-buttons">
        <button type="submit" class="btn">
          {t('spin.show')}
        </button>
        <button type="submit" name="pick" value="1">
          {t('tonight.pick_one')}
        </button>
      </div>
    </form>
  );
};

spin.get('/spin', async (c) => {
  const q = c.req.query();
  const f = parseSpinFilters(q);
  const picking = q['pick'] === '1';
  const swap = !!c.req.header('HX-Request');
  // the form's choices ride in the results' batch, and only the whole page shows the form
  const found = await recordsForTonight(c.env.DB, f, todayOf(c), { limit: SPIN_LIMIT, pick: picking, notId: shownPick(q['not']), choices: !swap });
  const view: View = { picking, records: found.records, total: found.total };
  const i18n = c.get('i18n');
  const { t } = i18n;
  const status = spinStatusLine(view, f, i18n);
  // one URL answers both ways (the whole page, or the results for htmx), so a cache must key on the header
  c.header('Vary', 'HX-Request');

  if (swap) {
    return partial(
      c,
      <>
        <Results view={view} f={f} />
        {/* out of band, into the live region that was already on the page, so a screen reader hears the change */}
        <output id="play-status" hx-swap-oob="innerHTML">
          {status}
        </output>
      </>,
    );
  }

  return page(
    c,
    t('shelf.spin_tonight'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('spin.title')}</h1>
          <span class="sub">{t('spin.sub')}</span>
        </div>
      </div>
      <Filters f={f} choices={found.choices ?? { tags: [], decades: [] }} />
      <output id="play-status" class="play-status" aria-live="polite">
        {status}
      </output>
      <div id="play-results">
        <Results view={view} f={f} />
      </div>
    </>,
  );
});

export default spin;
