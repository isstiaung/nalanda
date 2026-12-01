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
import { formatLabel, formatsOf } from '../lib/formats';
import {
  anySpinFilter,
  describeSpinFilters,
  parseSpinFilters,
  REST_CHOICES,
  restLabel,
  SPIN_FORMATS,
  spinFilterParams,
  type SpinFilters,
} from '../lib/spin';
import { page, todayOf } from '../views/layout';
import { shownPick, TonightList, TonightPick } from './play';

const spin = new Hono<AppEnv>();

/** At most this many records listed; past it the page says how many more there are, in random order anyway. */
export const SPIN_LIMIT = 60;

const records = (n: number) => (n === 1 ? '1 record' : `${n} records`);

const NONE_HERE = 'No records to put on: none in the collection, or every copy is out on loan.';
const NONE_FIT = 'No record fits — try another format, tag or decade, or one played more recently.';

/** What the page knows of a record, as a line of mono facts: the forms it is held in, its year, and its last play. */
const RecordFacts: FC<{ record: TonightRecord }> = ({ record }) => {
  const formats = formatsOf(record).map(formatLabel);
  return (
    <p class="game-facts">
      {formats.length ? <span>{formats.join(' · ')}</span> : null}
      {record.year !== null ? <span>{record.year}</span> : null}
      <span class="game-last">{record.lastPlayed ? `last played ${ledgerDate(record.lastPlayed)}` : 'not played yet'}</span>
    </p>
  );
};

type View = { picking: boolean; records: TonightRecord[]; total: number };

/** The one sentence the live region reads out after every swap: how many fit, or what was picked. */
export function spinStatusLine(view: View, f: SpinFilters): string {
  const asked = describeSpinFilters(f);
  if (!view.total) return anySpinFilter(f) ? `No record fits ${asked}.` : NONE_HERE;
  const pick = view.picking ? view.records[0] : undefined;
  if (pick) return `Picked ${pick.title}, from ${records(view.total)} that fit.`;
  return `${view.total === 1 ? '1 record fits' : `${view.total} records fit`}${asked ? ` ${asked}` : ''}.`;
}

const listHref = (f: SpinFilters) => {
  const qs = spinFilterParams(f).toString();
  return `/spin${qs ? `?${qs}` : ''}`;
};

const Results: FC<{ view: View; f: SpinFilters }> = ({ view, f }) => {
  const pick = view.picking ? view.records[0] : undefined;
  if (pick) {
    return (
      <TonightPick
        pick={pick}
        action="/spin"
        params={spinFilterParams(f)}
        facts={<RecordFacts record={pick} />}
        again="Not this one"
        seeAll={{ href: listHref(f), label: view.total === 1 ? 'See the record that fits' : `See all ${view.total} that fit` }}
      />
    );
  }
  if (!view.records.length) return <p class="muted play-empty">{anySpinFilter(f) ? NONE_FIT : NONE_HERE}</p>;
  return (
    <>
      <TonightList list={view.records} facts={(r) => <RecordFacts record={r} />} />
      {view.total > view.records.length ? (
        <p class="muted play-more">
          Showing {view.records.length} of {view.total}, in random order — narrow it down, or let it pick one.
        </p>
      ) : null}
    </>
  );
};

const Filters: FC<{ f: SpinFilters; choices: SpinChoices }> = ({ f, choices }) => {
  // whatever the URL asked for stays selected, even when no record here carries it any more
  const tags = f.tag !== null && !choices.tags.includes(f.tag) ? [...choices.tags, f.tag].sort() : choices.tags;
  const decades = [...new Set([...choices.decades, ...(f.decade !== null ? [f.decade] : [])])].sort((a, b) => a - b);
  const rests = [...new Set([...REST_CHOICES, ...(typeof f.rest === 'number' ? [f.rest] : [])])].sort((a, b) => a - b);
  return (
    <form method="get" action="/spin" class="play-filters" hx-get="/spin" hx-target="#play-results" hx-swap="innerHTML">
      <label>
        Format
        <select name="format">
          <option value="" selected={f.format === null}>
            Any format
          </option>
          {SPIN_FORMATS.map((x) => (
            <option value={x.code} selected={f.format === x.code}>
              {x.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        Tag
        <select name="tag">
          <option value="" selected={f.tag === null}>
            Any tag
          </option>
          {tags.map((tag) => (
            <option value={tag} selected={f.tag === tag}>
              {tag}
            </option>
          ))}
        </select>
      </label>
      <label>
        Decade
        <select name="decade">
          <option value="" selected={f.decade === null}>
            Any decade
          </option>
          {decades.map((d) => (
            <option value={String(d)} selected={f.decade === d}>
              {d}s
            </option>
          ))}
        </select>
      </label>
      <label>
        Last played
        <select name="rest">
          <option value="" selected={f.rest === null}>
            Any time
          </option>
          {rests.map((m) => (
            <option value={String(m)} selected={f.rest === m}>
              Not in {restLabel(m)}
            </option>
          ))}
          <option value="never" selected={f.rest === 'never'}>
            Never
          </option>
        </select>
      </label>
      <div class="play-buttons">
        <button type="submit" class="btn">
          Show records
        </button>
        <button type="submit" name="pick" value="1">
          Pick one for us
        </button>
      </div>
    </form>
  );
};

spin.get('/spin', async (c) => {
  const q = c.req.query();
  const f = parseSpinFilters(q);
  const picking = q['pick'] === '1';
  const partial = !!c.req.header('HX-Request');
  // the form's choices ride in the results' batch, and only the whole page shows the form
  const found = await recordsForTonight(c.env.DB, f, todayOf(c), { limit: SPIN_LIMIT, pick: picking, notId: shownPick(q['not']), choices: !partial });
  const view: View = { picking, records: found.records, total: found.total };
  const status = spinStatusLine(view, f);
  // one URL answers both ways (the whole page, or the results for htmx), so a cache must key on the header
  c.header('Vary', 'HX-Request');

  if (partial) {
    return c.html(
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
    'Spin tonight',
    <>
      <div class="page-head">
        <div>
          <h1>What should we spin tonight?</h1>
          <span class="sub">RECORDS ON THE SHELVES, NOT OUT ON LOAN</span>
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
