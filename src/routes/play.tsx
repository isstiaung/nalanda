// "What should we play tonight?" (ARCH.md §16 #60): the household says how many players, how much time and what
// weight, and gets the board games that fit in random order — or one, picked for it. In the app only: no share page
// or connection sees this page, and it never calls BGG. One handler, two renders: the whole page, or for htmx the
// results alone, with the status line that announces them swapped in out of band.
import { Hono } from 'hono';
import type { Child, FC } from 'hono/jsx';
import { gamesForTonight, pickGameForTonight, type TonightGame } from '../db/queries';
import type { Item } from '../db/schema';
import type { AppEnv } from '../env';
import {
  anyFilter,
  gameFilterParams,
  parseGameFilters,
  TIME_CHOICES,
  WEIGHT_BANDS,
  weightBand,
  WEIGHTS,
  type GameFilters,
  type Weight,
} from '../lib/games';
import { ledgerDate } from '../lib/dates';
import { ENGLISH, type Translator } from '../i18n';
import { BggAttribution } from '../views/attribution';
import { accNo, Cover } from '../views/components';
import { Fill, useI18n } from '../views/i18n';
import { page, partial, todayOf } from '../views/layout';

const play = new Hono<AppEnv>();

/** At most this many games in each group; past it the page says how many more there are, in random order anyway. */
export const TONIGHT_LIMIT = 60;

/** The pick "Pick another" was pressed on, from `?not=` — anything but a positive id is none. */
export function shownPick(raw: string | undefined): number | null {
  const id = Number(raw);
  return raw && /^\d{1,12}$/.test(raw) && Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A weight band's name, in the page's language. */
const weightLabel = (i18n: Translator, w: Weight): string => i18n.t(`play.weight_${w}`);

/** "45 min", "1 hour", "1½ hours", "3 hours", in the page's language. */
export function minutesText(i18n: Translator, m: number): string {
  if (m >= 60 && m % 60 === 0) return i18n.n('tonight.hours', m / 60);
  if (m >= 60 && m % 30 === 0) return i18n.t('tonight.hours_half', { hours: Math.floor(m / 60) });
  return i18n.t('tonight.min', { count: m });
}

/** "for 4 players, within 1 hour, light" — what was asked, as the status line and empty states say it. */
export function describeFilters(f: GameFilters, i18n: Translator = ENGLISH): string {
  const parts: string[] = [];
  if (f.players !== null) parts.push(i18n.n('play.asked_players', f.players));
  if (f.minutes !== null) parts.push(i18n.t('play.asked_time', { time: minutesText(i18n, f.minutes) }));
  if (f.weight !== null) parts.push(weightLabel(i18n, f.weight).toLowerCase());
  return parts.join(', ');
}

const range = (lo: number | null, hi: number | null) => (lo === null ? null : hi === null || hi === lo ? `${lo}` : `${lo}–${hi}`);
const trim = (n: number) => String(Math.round(n * 100) / 100);

/** What the page knows of a game, as a line of mono facts; a missing one says so, since the filters depend on it. */
const GameFacts: FC<{ game: TonightGame; today: string }> = ({ game }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const players = range(game.playersMin, game.playersMax);
  const band = weightBand(game.weight);
  return (
    <p class="game-facts">
      {players ? <span>{i18n.n('play.fact_players', game.playersMax === 1 ? 1 : 2, { range: players })}</span> : <span class="missing">{t('play.players_unknown')}</span>}
      {game.minutes !== null ? <span>{t('tonight.min', { count: trim(game.minutes) })}</span> : <span class="missing">{t('play.time_unknown')}</span>}
      {game.weight !== null && band ? (
        <span>
          {weightLabel(i18n, band)} · {game.weight.toFixed(2)}
        </span>
      ) : (
        <span class="missing">{t('play.weight_unknown')}</span>
      )}
      <span class="game-last">{game.lastPlayed ? t('play.last_played', { date: ledgerDate(game.lastPlayed) }) : t('play.not_played')}</span>
    </p>
  );
};

/** What a row needs of an item, whatever it is: "What should we spin tonight?" lists records the same way (§16 #107). */
export type TonightRow = Pick<Item, 'id' | 'title' | 'creators' | 'coverKey' | 'mediaType'>;

/** The list both pages show: cover, title, who made it, and a line of facts the page supplies for each row. */
export function TonightList<T extends TonightRow>({ list, facts }: { list: T[]; facts: (row: T) => Child }) {
  return (
  <ul class="game-list">
    {list.map((g) => (
      <li class="game-row">
        {/* the title is the link a reader or keyboard uses; the cover is a larger target for a pointer */}
        <a href={`/items/${g.id}`} class="game-thumb" tabindex={-1} aria-hidden="true">
          <Cover coverKey={g.coverKey} title={g.title} mediaType={g.mediaType} />
        </a>
        <div class="game-body">
          <a href={`/items/${g.id}`} class="game-title">
            {g.title}
          </a>
          {g.creators ? <small class="game-by">{g.creators}</small> : null}
          {facts(g)}
        </div>
      </li>
    ))}
  </ul>
  );
}

const GameList: FC<{ list: TonightGame[]; today: string }> = ({ list, today }) => (
  <TonightList list={list} facts={(g) => <GameFacts game={g} today={today} />} />
);

/**
 * Tonight's pick, with the form that draws another: the filters ride as hidden fields, `not` names this pick, and the
 * button keeps its id across the swap so htmx gives focus back to it. `action` is the page's own path. Both pages
 * word the button the same way — "Pick another" — as they share everything else here.
 */
export const TonightPick: FC<{
  pick: TonightRow;
  action: string;
  params: URLSearchParams;
  facts: Child;
  seeAll: { href: string; label: string };
}> = ({ pick, action, params, facts, seeAll }) => {
  const { t } = useI18n();
  return (
    <div class="panel read-next play-pick">
      <a href={`/items/${pick.id}`} class="read-next-cover" tabindex={-1} aria-hidden="true">
        <Cover coverKey={pick.coverKey} title={pick.title} mediaType={pick.mediaType} />
      </a>
      <div class="read-next-body">
        <p class="eyebrow">{t('tonight.pick')}</p>
        <a href={`/items/${pick.id}`} class="read-next-title">
          {pick.title}
        </a>
        {pick.creators ? <p class="read-next-by">{pick.creators}</p> : null}
        {facts}
        <p class="read-next-line">
          <small class="acc-no">{accNo(pick.id)}</small>
        </p>
        <div class="read-actions">
          <form method="get" action={action} hx-get={action} hx-target="#play-results" hx-swap="innerHTML">
            {[...params].map(([k, v]) => (
              <input type="hidden" name={k} value={v} />
            ))}
            <input type="hidden" name="pick" value="1" />
            <input type="hidden" name="not" value={String(pick.id)} />
            {/* keeps its id across the swap, so htmx gives focus back to it */}
            <button type="submit" class="btn" id="play-again">
              {t('tonight.again')}
            </button>
          </form>
          <a href={seeAll.href}>{seeAll.label}</a>
        </div>
      </div>
    </div>
  );
};

type ListView = { mode: 'list'; fit: TonightGame[]; fitTotal: number; unknown: TonightGame[]; unknownTotal: number };
type PickView = { mode: 'pick'; pick: TonightGame | null; fitTotal: number; unknownTotal: number };
type View = ListView | PickView;

/** The one sentence the live region reads out after every swap: how many fit, or what was picked. */
export function statusLine(view: View, f: GameFilters, i18n: Translator = ENGLISH): string {
  const { t, n } = i18n;
  const asked = describeFilters(f, i18n);
  const more = view.unknownTotal ? ` ${n('play.more', view.unknownTotal)}` : '';
  const noneFit = asked ? t('play.none_fit_asked', { asked }) : t('play.none_fit');
  if (!view.fitTotal && !view.unknownTotal) return anyFilter(f) ? noneFit : t('play.none_here');
  if (view.mode === 'pick') {
    if (!view.pick) return `${asked ? t('play.nothing_to_pick_asked', { asked }) : t('play.nothing_to_pick')}${more}`;
    return n('play.picked', view.fitTotal, { title: view.pick.title });
  }
  if (!view.fitTotal) return `${noneFit}${more}`;
  return `${asked ? n('play.fit_asked', view.fitTotal, { asked }) : n('play.fit', view.fitTotal)}${more}`;
}

const listHref = (f: GameFilters) => {
  const qs = gameFilterParams(f).toString();
  return `/play${qs ? `?${qs}` : ''}`;
};

const Results: FC<{ view: View; f: GameFilters; today: string }> = ({ view, f, today }) => {
  const { t, n } = useI18n();
  if (view.mode === 'pick') {
    const pick = view.pick;
    return pick ? (
      <TonightPick
        pick={pick}
        action="/play"
        params={gameFilterParams(f)}
        facts={<GameFacts game={pick} today={today} />}
        seeAll={{ href: listHref(f), label: view.fitTotal === 1 ? t('play.see_one') : t('tonight.see_all', { count: view.fitTotal }) }}
      />
    ) : (
      <p class="muted play-empty">
        {view.unknownTotal ? (
          <Fill text={t('play.pick_none_unknown')} with={{ link: <a href={listHref(f)}>{n('play.pick_none_link', view.unknownTotal)}</a> }} />
        ) : (
          t('play.pick_none')
        )}
      </p>
    );
  }
  return (
    <>
      {view.fit.length ? (
        <>
          <GameList list={view.fit} today={today} />
          {view.fitTotal > view.fit.length ? <p class="muted play-more">{t('tonight.showing', { shown: view.fit.length, total: view.fitTotal })}</p> : null}
        </>
      ) : (
        <p class="muted play-empty">{view.fitTotal || view.unknownTotal || anyFilter(f) ? t('play.none_fit_try') : t('play.none_here')}</p>
      )}
      {view.unknown.length ? (
        <section class="play-unknown" aria-labelledby="play-unknown-head">
          <h2 class="eyebrow" id="play-unknown-head">
            {t('play.unknown_head', { count: view.unknownTotal })}
          </h2>
          <p class="muted">{t('play.unknown_help')}</p>
          <GameList list={view.unknown} today={today} />
          {view.unknownTotal > view.unknown.length ? <p class="muted play-more">{t('play.unknown_showing', { shown: view.unknown.length, total: view.unknownTotal })}</p> : null}
        </section>
      ) : null}
    </>
  );
};

const Filters: FC<{ f: GameFilters }> = ({ f }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const weightChoice = (w: Weight) => {
    const label = weightLabel(i18n, w);
    if (w === 'light') return t('play.weight_under', { label, n: WEIGHT_BANDS[w].below });
    if (w === 'heavy') return t('play.weight_up', { label, n: WEIGHT_BANDS[w].from });
    return t('play.weight_between', { label, from: WEIGHT_BANDS[w].from, below: WEIGHT_BANDS[w].below });
  };
  return (
    <form method="get" action="/play" class="play-filters" hx-get="/play" hx-target="#play-results" hx-swap="innerHTML">
      <label>
        {t('play.players')}
        <input type="number" name="players" min="1" max="99" step="1" inputmode="numeric" value={f.players ?? ''} placeholder={t('play.any')} />
      </label>
      <label>
        {t('play.time')}
        <select name="time">
          <option value="" selected={f.minutes === null}>
            {t('play.time_any')}
          </option>
          {/* a time from the URL that isn't one of the choices stays selected, rather than reading as "any" */}
          {[...new Set([...TIME_CHOICES, ...(f.minutes !== null ? [f.minutes] : [])])]
            .sort((a, b) => a - b)
            .map((m) => (
              <option value={String(m)} selected={f.minutes === m}>
                {t('play.time_up_to', { time: minutesText(i18n, m) })}
              </option>
            ))}
        </select>
      </label>
      <label>
        {t('play.weight')}
        <select name="weight">
          <option value="" selected={f.weight === null}>
            {t('play.weight_any')}
          </option>
          {WEIGHTS.map((w) => (
            <option value={w} selected={f.weight === w}>
              {weightChoice(w)}
            </option>
          ))}
        </select>
      </label>
      <div class="play-buttons">
        <button type="submit" class="btn">
          {t('play.show')}
        </button>
        <button type="submit" name="pick" value="1">
          {t('tonight.pick_one')}
        </button>
      </div>
    </form>
  );
};

play.get('/play', async (c) => {
  const q = c.req.query();
  const f = parseGameFilters(q);
  const picking = q['pick'] === '1';
  const today = todayOf(c);
  const i18n = c.get('i18n');
  const { t } = i18n;
  const view: View = picking
    ? { mode: 'pick', ...(await pickGameForTonight(c.env.DB, f, shownPick(q['not']))) }
    : { mode: 'list', ...(await gamesForTonight(c.env.DB, f, TONIGHT_LIMIT)) };
  const status = statusLine(view, f, i18n);
  // one URL answers both ways (the whole page, or the results for htmx), so a cache must key on the header
  c.header('Vary', 'HX-Request');

  if (c.req.header('HX-Request')) {
    return partial(
      c,
      <>
        <Results view={view} f={f} today={today} />
        {/* out of band, into the live region that was already on the page, so a screen reader hears the change */}
        <output id="play-status" hx-swap-oob="innerHTML">
          {status}
        </output>
      </>,
    );
  }

  return page(
    c,
    t('shelf.play_tonight'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('play.title')}</h1>
          <span class="sub">{t('play.sub')}</span>
        </div>
      </div>
      <Filters f={f} />
      {/* an <output> is a live status region of its own (role "status"), which the lint prefers to a role on a <p> */}
      <output id="play-status" class="play-status" aria-live="polite">
        {status}
      </output>
      <div id="play-results">
        <Results view={view} f={f} today={today} />
      </div>
      {/* players, time and weight are BGG's (§16 #44): its credit sits under them */}
      <BggAttribution />
    </>,
  );
});

export default play;
