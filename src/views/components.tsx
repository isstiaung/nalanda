import { HISTORY_DAYS, type HistoryEntry } from '../db/queries';
import type { FC } from 'hono/jsx';
import type { PastLoan } from '../db/queries';
import type { Borrow, CustomField, CustomKind, Item, ItemStatus, Library, MediaType, Share } from '../db/schema';
import { ITEM_STATUSES, MEDIA_GRADES, MEDIA_TYPES, SLEEVE_GRADES } from '../db/schema';
import { GRADE_NAME, isRecord } from '../lib/condition';
import { releaseIdOf, splitPressing, trackCount, type Track } from '../lib/pressing';
import { goalPace, goalPercent, paceLabel, pacePercent } from '../lib/goals';
import { currencyDigits, formatCount, formatMoney, isStoredPrice, minorToDecimal, type CurrencyTotal } from '../lib/money';
import { PROGRESS_PATTERN, progressPercent } from '../lib/progress';
import { linkHost } from '../lib/links';
import { GUEST_ROWS, hasPlayers, isPlayable, MAX_GUEST_NAME, MAX_PLAYERS_PER_PLAY } from '../lib/plays';
import { latestReadDate, ordinal, summarizeReads, type ReadDraft, type ReadRow } from '../lib/reads';
import { formatSeriesNumber, MAX_SERIES_NAME } from '../lib/series';
import { ITEM_TEXT_LIMITS, MAX_DETAILS_JSON, MAX_LOAN_CONTACT, MAX_LOAN_NAME, MAX_LOAN_NOTE, MAX_REVIEW } from '../lib/limits';
import { parseDetails } from '../lib/share';
import { CUSTOM_FORM_MARKER, customInputName, describeCustomHistory, MAX_CUSTOM_TEXT, type CustomValue, type CustomValues } from '../lib/custom';
import type { Candidate } from '../metadata';
import { DiscogsAttribution, DiscogsCredit, discogsLink, discogsUrl, googleResultLink } from './attribution';
import { ledgerDate, ledgerDateTime } from '../lib/dates';
import { CoverPhotoField } from './cover-photo';
import { ALL_FORMATS, FORMATS, formatLabel, formatsOf, MAX_EDITIONS_PER_ITEM, type EditionDraft } from '../lib/formats';
import { DEFAULT_LANGUAGE, LANGUAGES, languageName } from '../lib/language';
import { ENGLISH, isStringKey, type PluralKey, type StringKey, type Translator } from '../i18n';
import { Fill, lengthUnit, mediaLabel, statusLabel, useI18n } from './i18n';

export const MEDIA_LABEL: Record<MediaType, string> = {
  book: 'Book',
  boardgame: 'Board game',
  vinyl: 'Vinyl',
  movie: 'Movie',
  music: 'Music',
  videogame: 'Video game',
  other: 'Other',
};

/** What an item's length counts, by type — the item page and share pages say "304 pages", not a bare 304. */
export const LENGTH_UNIT: Partial<Record<MediaType, string>> = {
  book: 'pages',
  boardgame: 'min play time',
  vinyl: 'tracks',
  movie: 'min',
  music: 'tracks',
  videogame: 'hours',
};

/** A percentage as an attribute's value: a whole number from 0 to 100, whatever it was given. */
const percentOf = (value: number) => `${Math.min(100, Math.max(0, Math.round(Number.isFinite(value) ? value : 0)))}%`;

/**
 * How much of its track a bar fills — or, with `rising`, how tall a chart's column stands. An empty <svg>, sized by
 * its `width` or `height` attribute and painted by its class: a size that is a number per item can't be a class, and a
 * `style` attribute is refused by every page's Content-Security-Policy (ARCH.md §16 #118). No script, so it is right
 * in the first paint; its track is hidden from assistive tech, which reads the figure beside it.
 */
export const ProgressFill: FC<{ percent: number; rising?: boolean }> = ({ percent, rising }) =>
  rising ? (
    <svg class="yr-fill" height={percentOf(percent)} aria-hidden="true" focusable="false" />
  ) : (
    <svg class="progress-fill" width={percentOf(percent)} aria-hidden="true" focusable="false" />
  );

/** A tick across a bar at `percent` of its width — a goal's pace (§16 #118: placed by an attribute, as ProgressFill is). */
const PaceTick: FC<{ percent: number; title: string }> = ({ percent, title }) => (
  <svg class="goal-pace-layer" aria-hidden="true" focusable="false">
    <rect class="goal-pace" x={percentOf(percent)} width="2" height="14" rx="1">
      <title>{title}</title>
    </rect>
  </svg>
);

/** A media type's line glyph, drawn by app.css in the text's colour (`.glyph-book`…): decoration beside a title or a
 *  type already in words, so hidden from assistive tech. A type this version doesn't know (an old trash row's) draws the
 *  plain box. public/covers.js makes the same element for a cover that fails to load. */
export const MediaGlyph: FC<{ type: string }> = ({ type }) => (
  <span class={`glyph glyph-${(MEDIA_TYPES as readonly string[]).includes(type) ? type : 'other'}`} aria-hidden="true"></span>
);

/** What stands where a cover would: the type's glyph and, where there is room for it, the title set as a title page. */
export const CoverFallback: FC<{ type: MediaType; title: string }> = ({ type, title }) => (
  <div class="cover-fallback" aria-hidden="true">
    <MediaGlyph type={type} />
    <span class="cover-title">{title}</span>
  </div>
);

export const STATUS_LABEL: Record<ItemStatus, string> = {
  not_started: 'Not started',
  in_progress: 'In progress',
  completed: 'Completed',
  abandoned: 'Abandoned',
};

/**
 * "Board games · In progress · Owned" — how a share view's captured filters read. A gift list reads as its member's
 * want list: `wantOf` is their username, for the admin's own pages inside the app — never a public one.
 */
export function shareScopeLabel(v: Share, wantOf?: string | null, i18n: Translator = ENGLISH): string {
  const { t } = i18n;
  if (v.wantUserId !== null) return t('scope.want_list', { name: wantOf ?? t('scope.a_member') });
  const parts: string[] = [];
  if (v.tag) parts.push(`#${v.tag}`);
  if (v.mediaType) parts.push(mediaLabel(i18n, v.mediaType));
  if (v.status) parts.push(statusLabel(i18n, v.status));
  if (v.owned !== null) parts.push(v.owned ? t('pill.owned') : t('pill.not_owned'));
  return parts.length ? parts.join(' · ') : t('scope.whole_shelf');
}

const STATUS_PILL_CLASS: Record<ItemStatus, string> = {
  not_started: 'pill',
  in_progress: 'pill progress',
  completed: 'pill done',
  abandoned: 'pill dropped',
};

/** A refused form's fields point at the message that says why (aria-describedby), and are marked invalid. */
export const invalid = (error: string | undefined | false, id: string) =>
  error ? { 'aria-invalid': 'true' as const, 'aria-describedby': id } : {};

/** rating is stored as half-stars 0–10, rendered as ★★★½ */
export function stars(rating: number | null | undefined): string {
  if (!rating) return '';
  return '★'.repeat(Math.floor(rating / 2)) + (rating % 2 ? '½' : '');
}

/** The registrar's accession number: № 000142 */
export function accNo(id: number): string {
  return `№ ${String(id).padStart(6, '0')}`;
}

/** First 4-digit year in a fuzzy published string, or the string itself if short. */
export function yearOf(published: string | null): string {
  if (!published) return '';
  const m = published.match(/\d{4}/);
  return m ? m[0] : published;
}

/** With `href` the pill is a link to what shares its status (§16 #137) — in the app only, never on a share page. */
export const StatusPill: FC<{ status: ItemStatus; href?: string }> = ({ status, href }) =>
  href ? (
    <a class={STATUS_PILL_CLASS[status]} href={href}>
      {statusLabel(useI18n(), status)}
    </a>
  ) : (
    <span class={STATUS_PILL_CLASS[status]}>{statusLabel(useI18n(), status)}</span>
  );

/** copies = 0: in the ledger, not on the shelf — a reading-log entry. */
export const NotOwnedPill: FC = () => <span class="pill ghost">{useI18n().t('pill.not_owned')}</span>;
/** What the history calls each of an item's fields (§16 #84); a column it doesn't know is shown by its name. */
const HISTORY_FIELD: Record<string, StringKey> = {
  title: 'column.title',
  creators: 'itemform.creators',
  publisher: 'item.publisher',
  published: 'item.published',
  description: 'itemform.description',
  length: 'item.length',
  isbn13: 'item.isbn13',
  isbn10_upc: 'item.isbn10',
  media_type: 'item.type',
  library_id: 'item.shelf',
  copies: 'item.copies',
  location: 'item.location',
  notes: 'problem.field_notes',
  language: 'item.language',
  original_title: 'itemform.original_title',
  cover_key: 'history.cover',
  formats: 'itemform.held_as',
  series_id: 'item.series',
  series_number: 'history.series_number',
  purchase_price: 'history.price',
  purchase_currency: 'history.currency',
  media_condition: 'history.media',
  sleeve_condition: 'history.sleeve',
  details: 'item.details',
  custom: 'itemform.fields', // the custom fields' values (§16 #95), as the column holds them
};

/**
 * The item's history (§16 #84), for admins: each change to one of its own fields, newest first — when, who, the field,
 * before and after. Reads, reviews and plays aren't here: they show who did them already.
 */
export const ItemHistory: FC<{ entries: HistoryEntry[]; fields?: CustomField[] }> = ({ entries, fields }) => {
  // a custom row holds the column's JSON by id (§16 #95): shown through the fields' names, as the item page shows values
  const { t, n } = useI18n();
  const shown = (e: HistoryEntry, value: string | null) => (e.field === 'custom' ? describeCustomHistory(value, fields ?? []) : value);
  return (
  <details class="item-history">
    <summary>
      {t('history.title')}{' '}
      <small class="muted">{entries.length ? n('history.sub', entries.length, { days: HISTORY_DAYS }) : t('history.sub_none', { days: HISTORY_DAYS })}</small>
    </summary>
    {entries.length ? (
      <div class="data-table">
        <table>
          <thead>
            <tr>
              <th>{t('history.when')}</th>
              <th>{t('history.who')}</th>
              <th>{t('members.fields_field')}</th>
              <th>{t('history.before')}</th>
              <th>{t('history.after')}</th>
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr>
                <td class="date">{ledgerDateTime(e.at)}</td>
                <td>{e.by ?? <span class="muted">—</span>}</td>
                <td>{Object.hasOwn(HISTORY_FIELD, e.field) ? t(HISTORY_FIELD[e.field]!) : e.field}</td>
                <td class="history-value">{shown(e, e.before) ?? <span class="muted">—</span>}</td>
                <td class="history-value">{shown(e, e.after) ?? <span class="muted">—</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    ) : (
      <p class="muted">{t('history.none', { days: HISTORY_DAYS })}</p>
    )}
  </details>
  );
};

/** Borrowed from someone not on Nalanda (§16 #82), beside "Not owned" — in the app only. */
export const BorrowedPill: FC = () => <span class="pill borrowed">{useI18n().t('pill.borrowed')}</span>;

/**
 * Borrowed from someone not on Nalanda (§16 #82), on a Not owned item's page: the open borrow with its return, the
 * past ones, and — while none is open — the form to record one. The mirror of the lend form.
 */
export const BorrowedFrom: FC<{ itemId: number; borrows: Borrow[]; today: string }> = ({ itemId, borrows, today }) => {
  const { t } = useI18n();
  const open = borrows.filter((b) => !b.returnedOn);
  const past = borrows.filter((b) => b.returnedOn);
  return (
    <div class="borrowed-from">
      {open.map((b) => {
        const overdue = !!(b.dueOn && b.dueOn < today);
        return (
          <form method="post" action={`/borrows/${b.id}/return`} class="inline-form">
            <span class={overdue ? 'error' : undefined}>
              <Fill text={t('borrowfrom.line')} with={{ lender: <strong>{b.lender}</strong>, date: <span class="mono">{b.borrowedOn}</span> }} />
              {b.dueOn ? <Fill text={t('borrowfrom.due')} with={{ date: <span class="mono">{b.dueOn}</span> }} /> : null}
              {/* said in words, not by the vermilion alone */}
              {overdue ? <strong>{t('item.lent_overdue')}</strong> : null}
              {b.contact ? <small class="muted"> · {b.contact}</small> : null}
              {b.note ? <small class="muted"> · {b.note}</small> : null}
            </span>
            <button type="submit" class="btn">
              {t('item.mark_returned')}
            </button>
          </form>
        );
      })}
      {past.length ? (
        <ul class="borrow-history muted">
          {past.map((b) => (
            <li>
              <Fill
                text={t('borrowfrom.past')}
                with={{ lender: b.lender, from: <span class="mono">{b.borrowedOn}</span>, to: <span class="mono">{b.returnedOn}</span> }}
              />
            </li>
          ))}
        </ul>
      ) : null}
      {open.length ? null : (
        <form method="post" action={`/items/${itemId}/borrow`} class="inline-form lend-form">
          <input name="lender" placeholder={t('borrowfrom.lender')} aria-label={t('borrowfrom.lender')} maxlength={MAX_LOAN_NAME} required />
          <input name="contact" placeholder={t('item.contact')} aria-label={t('item.contact')} maxlength={MAX_LOAN_CONTACT} />
          <label>
            <span class="muted">{t('borrowfrom.due_label')}</span>
            <input type="date" name="dueOn" aria-label={t('borrowfrom.due_label')} />
          </label>
          <input name="note" placeholder={t('borrowfrom.note')} aria-label={t('borrowfrom.note')} maxlength={MAX_LOAN_NOTE} />
          <button type="submit">{t('borrowfrom.record')}</button>
        </form>
      )}
    </div>
  );
};

/** Someone in the household wants it, and it isn't owned (§16 #53): beside "Not owned", never saying whose want. */
export const WantedPill: FC = () => <span class="pill wanted">{useI18n().t('pill.wanted')}</span>;

/**
 * A book finished before and being read again (§16 #41). Its status column stays Completed, but it is being read now,
 * so it is listed under In progress too (§16 #64), and this pill stands in for "Completed" wherever status shows — a
 * re-read in an In progress list shouldn't look finished. Shelf cards, which show no status, carry it on its own.
 */
export const RereadingPill: FC<{ href?: string }> = ({ href }) =>
  href ? (
    <a class="pill rereading" href={href}>
      {useI18n().t('pill.rereading')}
    </a>
  ) : (
    <span class="pill rereading">{useI18n().t('pill.rereading')}</span>
  );

/** An item's status as the app shows it: its status pill, or "Re-reading" for a book being read again (§16 #64). A game
 *  or record (it takes plays, not reads) shows none: reading status means nothing there, though the column keeps its
 *  value for the export. */
export const StatusPills: FC<{ item: Pick<Item, 'status' | 'rereading'> & { mediaType?: MediaType }; shelf?: number }> = ({ item, shelf }) => {
  if (item.mediaType && isPlayable(item.mediaType)) return null;
  // `shelf`: the pill opens that shelf filtered to its status — a re-read is In progress there (matchesStatus)
  const href = (status: ItemStatus) => (shelf === undefined ? undefined : `/libraries/${shelf}?status=${status}`);
  return item.rereading ? <RereadingPill href={href('in_progress')} /> : <StatusPill status={item.status} href={href(item.status)} />;
};

/**
 * The item page's status, in a span htmx can replace out of band: starting, finishing or stopping a read changes
 * it from inside the Reading section. `oob` renders it for that swap.
 */
export const ItemStatusPills: FC<{ item: Pick<Item, 'status' | 'rereading' | 'libraryId'> & { mediaType?: MediaType }; oob?: boolean }> = ({ item, oob }) => (
  <span id="item-status" class="status-pills" hx-swap-oob={oob ? 'true' : undefined}>
    <StatusPills item={item} shelf={item.libraryId} />
  </span>
);

type ReadingRead = ReadRow & { createdAt?: string; readerId: number | null };
type ReadingPage = { id: number; page: number; at: string; readId: number | null; addedBy: number | null };

/** Who is looking at a book's page: members change their own reading and review, admins anyone's (§16 #43). */
export type Viewer = { id: number; admin: boolean };
/** A member of the household, as the book's page names them. */
export type Person = { id: number; username: string };

/** A member's name, or how a member removed since reads — `former`, in the page's language (`plays.former`). */
export const personName = (people: Person[], id: number | null, former: string = ENGLISH.t('plays.former')): string =>
  (id !== null ? people.find((p) => p.id === id)?.username : undefined) ?? former;

const htmxTo = (url: string) => ({ 'hx-post': url, 'hx-target': '#reading', 'hx-swap': 'outerHTML' });

/** A read's dates as a span: "2019-03-01 → 2019-03-20", with what isn't known left as "?". */
function readSpan({ t }: Translator, r: ReadDraft): string {
  if (r.status === 'in_progress') return t('reading.span_open', { began: r.beganOn ?? '?' });
  return r.beganOn === null && r.endedOn === null ? t('reading.dates_unknown') : `${r.beganOn ?? '?'} → ${r.endedOn ?? '?'}`;
}

function outcome({ t }: Translator, r: ReadDraft, rereading: boolean, lastPage: number | null): string {
  if (r.status === 'completed') return t('reading.out_finished');
  if (r.status === 'abandoned') return lastPage ? t('reading.out_stopped_at', { page: lastPage }) : t('reading.out_stopped');
  return t(rereading ? 'reading.out_rereading' : 'reading.out_reading');
}

/** A read's place among its reader's: "1st", "2nd", "11th" — a key for each English ending, which other languages word alike. */
const nthRead = ({ t }: Translator, n: number): string => t(`reading.nth_${ordinal(n).slice(-2) as 'st' | 'nd' | 'rd' | 'th'}`, { n });

const PageLog: FC<{ item: Item; entries: ReadingPage[]; removable: boolean }> = ({ item, entries, removable }) => {
  const { t } = useI18n();
  return entries.length ? (
    <ol class="progress-log">
      {entries.map((e) => (
        <li>
          <span class="mono">{t('share.page', { page: e.page })}</span>
          <span class="mono muted">{ledgerDate(e.at)}</span>
          {removable ? (
            <form method="post" action={`/items/${item.id}/progress/${e.id}/delete`} {...htmxTo(`/items/${item.id}/progress/${e.id}/delete`)}>
              <button type="submit" class="progress-delete" aria-label={t('reading.remove_page', { page: e.page, date: ledgerDate(e.at) })}>
                {t('shelf.remove')}
              </button>
            </form>
          ) : null}
        </li>
      ))}
    </ol>
  ) : null;
};

/**
 * One person's reading of a book, worked out from their reads alone (§16 #43): what the summary line, the buttons
 * and the page field say to them. `summarizeReads` is the household's rule, and with one person's reads it is that
 * person's.
 */
function personalReading({ t, n }: Translator, item: Item, reads: ReadingRead[], entries: ReadingPage[], person: number | null) {
  const mine = reads.filter((r) => r.readerId === person);
  const ids = new Set(mine.map((r) => r.id));
  // summarizeReads takes insertion order, where a later read is a newer one
  const state = summarizeReads([...mine].sort((a, b) => a.id - b.id));
  const open = mine.find((r) => r.status === 'in_progress') ?? null;
  // pages of the open read, or — for someone with no reads at all — pages they recorded before reads existed
  const current = open
    ? entries.filter((e) => e.readId === open.id)
    : mine.length
      ? []
      : entries.filter((e) => e.readId === null && e.addedBy === person);
  const page = open ? (current.at(-1)?.page ?? null) : null;
  const pagesOf = (r: ReadingRead) => entries.filter((e) => e.readId === r.id);
  let summary: string;
  if (open) {
    const since = { date: open.beganOn ?? '' };
    summary = state.rereading
      ? n(open.beganOn ? 'reading.again_since' : 'reading.again_unknown', state.readCount, since)
      : t(open.beganOn ? 'reading.since' : 'reading.since_unknown', since);
  } else if (state.readCount > 0) {
    const on = { date: state.completedOn ?? '', count: state.readCount };
    summary = state.completedOn
      ? t(state.readCount > 1 ? 'reading.finished_on_times' : 'reading.finished_on', on)
      : t(state.readCount > 1 ? 'reading.finished_unknown_times' : 'reading.finished_unknown', on);
  } else if (mine.length) {
    summary = state.completedOn ? t('reading.stopped_on', { date: state.completedOn }) : t('reading.stopped');
  } else {
    summary = t('reading.not_started');
  }
  return { mine, ids, state, open, current, page, pagesOf, summary, percent: page ? progressPercent(page, item.length) : null };
}

/**
 * Finish (on a date) and Stop for an open read — the reader's own, or, for an admin, anyone's (§16 #43): the routes
 * allow both to them, so the page offers both. Each form's own action is primary; Stop is secondary.
 */
const CloseReadForms: FC<{ item: Item; read: ReadingRead; today: string; rereading: boolean }> = ({ item, read, today, rereading }) => {
  const { t } = useI18n();
  const base = `/items/${item.id}`;
  return (
    <>
      {/* Ending a read is asked as a question of its own, below the page (§16 #137): the date says what it is the date
          of, each button what it does, and neither is the block's primary action — saving a page is. */}
      <p class="read-close-ask">{t('reading.close_q')}</p>
      <form method="post" action={`${base}/reads/${read.id}/finish`} class="inline-form" {...htmxTo(`${base}/reads/${read.id}/finish`)}>
        <label class="read-date">
          {t('reading.finished_date')} <input type="date" name="date" value={today} aria-label={t('reading.finished_date')} class="mono" />
        </label>
        <button type="submit" class="btn">
          {t('reading.finish')}
        </button>
      </form>
      <form method="post" action={`${base}/reads/${read.id}/stop`} class="inline-form" {...htmxTo(`${base}/reads/${read.id}/stop`)}>
        <button type="submit" class="btn">
          {t(rereading ? 'reading.stop_again' : 'reading.stop')}
        </button>
      </form>
    </>
  );
};

/** Where a read in progress has got to: "p. 120 of 300 · 40%", and the bar. The item page's, and the Now page's. */
export const ProgressLine: FC<{ page: number; length: number | null; percent: number | null }> = ({ page, length, percent }) => {
  const { t } = useI18n();
  return (
  <>
    <p>
      <span class="mono">
        {t('progress.page')} {page}
      </span>
      {length ? (
        <>
          {' '}
          {t('progress.of')}{' '}
          <span class="mono">{length}</span>
        </>
      ) : null}
      {percent !== null ? (
        <>
          {' · '}
          <span class="mono">{percent}%</span>
        </>
      ) : null}
    </p>
    {percent !== null ? (
      <div class="progress-track" aria-hidden="true">
        <ProgressFill percent={percent} />
      </div>
    ) : null}
  </>
  );
};

/**
 * A read in a history: its number, dates and outcome, and — for whoever may change it — the forms to correct it,
 * delete it, and (admins only) move it to another member with its pages (§16 #43).
 */
const ReadLine: FC<{
  item: Item;
  read: ReadingRead;
  n: number;
  pages: ReadingPage[];
  rereading: boolean;
  editable: boolean;
  moveTo: Person[];
}> = ({ item, read: r, n: nth, pages, rereading, editable, moveTo }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const base = `/items/${item.id}`;
  return (
    <li>
      <span class="mono">{nthRead(i18n, nth)}</span>
      <span class="mono">{readSpan(i18n, r)}</span>
      <span>{outcome(i18n, r, rereading, pages.at(-1)?.page ?? null)}</span>
      {pages.length ? <span class="muted">{n('reading.pages_logged', pages.length)}</span> : null}
      {editable ? (
        <details class="read-edit">
          <summary>{t('item.edit')}</summary>
          <form method="post" action={`${base}/reads/${r.id}`} class="inline-form" {...htmxTo(`${base}/reads/${r.id}`)}>
            <select name="status" aria-label={t('reading.outcome')}>
              <option value="completed" selected={r.status === 'completed'}>
                {t('reading.opt_finished')}
              </option>
              <option value="abandoned" selected={r.status === 'abandoned'}>
                {t('reading.stopped')}
              </option>
              <option value="in_progress" selected={r.status === 'in_progress'}>
                {t('reading.opt_now')}
              </option>
            </select>
            {/* labelled where they can be seen, as the Lend form's Due is: two bare date fields side by side on a phone
                read "dd/mm/yyyy" twice, with nothing to say which is which */}
            <label class="read-date">
              {t('item.began')} <input type="date" name="beganOn" value={r.beganOn ?? ''} class="mono" />
            </label>
            <label class="read-date">
              {t('reading.ended')} <input type="date" name="endedOn" value={r.endedOn ?? ''} class="mono" />
            </label>
            <button type="submit">{t('members.save')}</button>
          </form>
          <form
            method="post"
            action={`${base}/reads/${r.id}/delete`}
            class="inline-form"
            {...htmxTo(`${base}/reads/${r.id}/delete`)}
            hx-confirm={t('reading.delete_confirm')}
          >
            <button type="submit" class="btn-danger">
              {t(pages.length ? 'reading.delete_pages' : 'reading.delete')}
            </button>
          </form>
          {moveTo.length ? (
            <form method="post" action={`${base}/reads/${r.id}/move`} class="inline-form" {...htmxTo(`${base}/reads/${r.id}/move`)}>
              <select name="to" aria-label={t('reading.move_to')}>
                {moveTo.map((p) => (
                  <option value={String(p.id)}>{p.username}</option>
                ))}
              </select>
              <button type="submit" class="btn">
                {t(pages.length ? 'reading.move_pages' : 'reading.move')}
              </button>
            </form>
          ) : null}
          {r.status !== 'in_progress' ? <PageLog item={item} entries={pages} removable={false} /> : null}
        </details>
      ) : null}
    </li>
  );
};

/**
 * A book's reading: where the viewer's current read has got to, the controls to start, finish or stop one, and every
 * read of theirs so far with its pages (§16 #41) — and, when anyone else has read it or the household has more than
 * one member (`grouped`), everyone else's reading under their name (§16 #43). Everyone sees everyone's; only its
 * reader or an admin gets the forms to change a read. Swaps itself on every change (hx-target on the section), and
 * the household's status pill above it out of band, so nothing on the page goes stale. Books only — pages mean
 * nothing for a record or a board game, whose reads the edit form keeps.
 */
export const ReadingSection: FC<{
  item: Item;
  reads: ReadingRead[];
  entries: ReadingPage[];
  today: string;
  viewer: Viewer;
  people: Person[];
  grouped: boolean;
  error?: string;
  // the error is about the book's missing page count: it links to the edit form, where the count is set (§16 #126)
  errorEdit?: boolean;
  // the answer to Mark as finished: whose read it was — their summary, and no one else's, is ruled off once (app.css, §16 #137)
  justFinished?: number;
}> = ({ item, reads, entries, today, viewer, people, grouped, error, errorEdit, justFinished }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const former = t('plays.former');
  const me = personalReading(i18n, item, reads, entries, viewer.id);
  const { mine, open } = me;
  const base = `/items/${item.id}`;
  // admins move a read to anyone but its reader
  const moveTargets = (readerId: number | null) => (viewer.admin ? people.filter((p) => p.id !== readerId) : []);

  // everyone else who has read it, by name, and a member removed since last
  const others = [...new Set(reads.map((r) => r.readerId).filter((id) => id !== viewer.id))].sort((a, b) =>
    a === null ? 1 : b === null ? -1 : personName(people, a).localeCompare(personName(people, b)),
  );

  // a book never started offers two ways in — Start reading, or a page already reached: the first is the action, the
  // second its quieter alternative, so it comes after and isn't primary
  const start = open ? null : (
    <form method="post" action={`${base}/reads/start`} class="inline-form" {...htmxTo(`${base}/reads/start`)}>
      <button type="submit">{t(me.state.readCount > 0 ? 'reading.again' : mine.length ? 'reading.restart' : 'readnext.start')}</button>
    </form>
  );
  const own = (
    <>
      <p class={mine.length ? (justFinished === viewer.id ? 'reading-summary just-finished' : 'reading-summary') : 'reading-summary muted'}>{me.summary}</p>

      {open && me.page ? <ProgressLine page={me.page} length={item.length} percent={me.percent} /> : null}

      {start && !mine.length ? <div class="read-actions">{start}</div> : null}

      {/* pages go to an open read; recording one on a book never started starts it (§16 #34) */}
      {open || !mine.length ? (
        <form method="post" action={`${base}/progress`} class="inline-form reading-page-form" {...htmxTo(`${base}/progress`)}>
          {/* the question, in sight (§16 #137): a placeholder alone left the field and its button to be guessed at */}
          <label for="reading-page" class="reading-ask">
            {t('reading.where')}
          </label>
          {/* the id: htmx puts focus back on the page field after the section swaps (anything else, app.js) */}
          {/* a page, or a percentage of the book's page count (§16 #126): the text keyboard, since no numeric one has % */}
          <input
            id="reading-page"
            name="page"
            inputmode="text"
            autocomplete="off"
            pattern={PROGRESS_PATTERN}
            class="mono"
            size={9}
            placeholder={t('now.page_or_percent')}
            aria-describedby="reading-page-hint"
            required
          />
          {item.length ? <span class="muted">{t('reading.of_length', { count: item.length })}</span> : null}
          <small id="reading-page-hint" class="muted">
            {t(item.length ? 'reading.page_hint' : 'reading.page_hint_no_length')}
          </small>
          {/* saving a page is the block's one primary action; ending the read is secondary (.btn), Delete a danger action */}
          <button type="submit" class={open ? undefined : 'btn'}>
            {t('now.record')}
          </button>
        </form>
      ) : null}

      {error ? (
        <p class="error" role="alert">
          {error}
          {errorEdit ? (
            <>
              {' '}
              <a href={`${base}/edit`}>{t('reading.add_length')}</a>
            </>
          ) : null}
        </p>
      ) : null}

      <PageLog item={item} entries={me.current} removable={true} />

      {open ? (
        <div class="read-actions">
          <CloseReadForms item={item} read={open} today={today} rereading={me.state.rereading} />
        </div>
      ) : mine.length ? (
        <div class="read-actions">{start}</div>
      ) : null}

      {mine.length ? (
        <>
          <p class="eyebrow read-history-head">{t(grouped ? 'reading.your_reads' : 'reading.reads')}</p>
          <ol class="read-history">
            {mine.map((r, i) => (
              <ReadLine
                item={item}
                read={r}
                n={i + 1}
                pages={me.pagesOf(r)}
                rereading={me.state.rereading}
                editable={true}
                moveTo={moveTargets(r.readerId)}
              />
            ))}
          </ol>
        </>
      ) : null}

      <details class="read-edit read-add">
        <summary>{t('reading.add_past')}</summary>
        <form method="post" action={`${base}/reads`} class="inline-form" {...htmxTo(`${base}/reads`)}>
          <select name="status" aria-label={t('reading.outcome')}>
            <option value="completed">{t('reading.opt_finished')}</option>
            <option value="abandoned">{t('reading.stopped')}</option>
          </select>
          <label class="read-date">
            {t('item.began')} <input type="date" name="beganOn" class="mono" />
          </label>
          <label class="read-date">
            {t('reading.ended')} <input type="date" name="endedOn" class="mono" />
          </label>
          <button type="submit">{t('reading.add')}</button>
        </form>
      </details>
    </>
  );

  return (
    <div class="detail-section" id="reading">
      <p class="eyebrow">{t('nav.reading')}</p>
      {grouped ? (
        <div class="reader reader-self">
          <p class="reader-name">
            {t('now.you')} <span class="muted">· {personName(people, viewer.id, former)}</span>
          </p>
          {own}
        </div>
      ) : (
        own
      )}
      {others.map((id) => {
        const them = personalReading(i18n, item, reads, entries, id);
        const editable = viewer.admin;
        return (
          <div class="reader">
            <p class="reader-name">{personName(people, id, former)}</p>
            <p class={justFinished === id ? 'reading-summary just-finished' : 'reading-summary'}>{them.summary}</p>
            {them.open && them.page ? <ProgressLine page={them.page} length={item.length} percent={them.percent} /> : null}
            {/* an admin can take out a mistyped page of anyone's, and finish or stop their read; everyone else just sees */}
            {editable ? <PageLog item={item} entries={them.current} removable={true} /> : null}
            {editable && them.open ? (
              <div class="read-actions">
                <CloseReadForms item={item} read={them.open} today={today} rereading={them.state.rereading} />
              </div>
            ) : null}
            <ol class="read-history">
              {them.mine.map((r, i) => (
                <ReadLine
                  item={item}
                  read={r}
                  n={i + 1}
                  pages={them.pagesOf(r)}
                  rereading={them.state.rereading}
                  editable={editable}
                  moveTo={moveTargets(r.readerId)}
                />
              ))}
            </ol>
          </div>
        );
      })}
    </div>
  );
};

/**
 * Everyone's reads of a record, a board game or anything else that isn't a book (§16 #43), under their names — once the
 * household has more than one member. Each person's own are kept from the edit form, as ever; here a read's reader or
 * an admin corrects or deletes it, and an admin moves it to another member, as on a book's page. No pages, no Read
 * again: those are for books. Swaps itself on every change, like the Reading section it stands in for.
 */
export const ReadsByPerson: FC<{ item: Item; reads: ReadingRead[]; viewer: Viewer; people: Person[]; today: string; error?: string }> = ({
  item,
  reads,
  viewer,
  people,
  today,
  error,
}) => {
  const i18n = useI18n();
  const { t } = i18n;
  const former = t('plays.former');
  const readers = [...new Set(reads.map((r) => r.readerId))].sort((a, b) =>
    a === viewer.id ? -1 : b === viewer.id ? 1 : a === null ? 1 : b === null ? -1 : personName(people, a).localeCompare(personName(people, b)),
  );
  return (
    <div class="detail-section" id="reading">
      <p class="eyebrow">{t('nav.reading')}</p>
      {error ? (
        <p class="error" role="alert">
          {error}
        </p>
      ) : null}
      {readers.map((id) => {
        const them = personalReading(i18n, item, reads, [], id);
        return (
          // the viewer's own reads lead, styled as on a book's page
          <div class={id === viewer.id ? 'reader reader-self' : 'reader'}>
            <p class="reader-name">
              {id === viewer.id ? (
                <>
                  {t('now.you')} <span class="muted">· {personName(people, id, former)}</span>
                </>
              ) : (
                personName(people, id, former)
              )}
            </p>
            <p class="reading-summary">{them.summary}</p>
            {them.open && (viewer.admin || id === viewer.id) ? (
              <div class="read-actions">
                <CloseReadForms item={item} read={them.open} today={today} rereading={them.state.rereading} />
              </div>
            ) : null}
            <ol class="read-history">
              {them.mine.map((r, i) => (
                <ReadLine
                  item={item}
                  read={r}
                  n={i + 1}
                  pages={[]}
                  rereading={them.state.rereading}
                  editable={viewer.admin || id === viewer.id}
                  moveTo={viewer.admin ? people.filter((p) => p.id !== r.readerId) : []}
                />
              ))}
            </ol>
          </div>
        );
      })}
    </div>
  );
};

// ---------- plays (ARCH.md §16 #54) ----------

type PlayerSeat = { userId: number | null; name: string | null; won: boolean };
type PlayLine = { id: number; playedOn: string; loggedBy: number | null; players?: PlayerSeat[] };
type Tally = { userId: number | null; name: string | null; plays: number; wins: number };

/** A player's name inside the app: a member's username, a guest's name as typed, or how a member removed since reads. */
const seatName = (people: Person[], seat: { userId: number | null; name: string | null }, former: string): string =>
  seat.userId !== null ? personName(people, seat.userId, former) : (seat.name ?? former);

/**
 * Who played, and who won (§16 #108) — the fields of the log form's "Who played?" and of a play's players page. Every
 * member a row with "played" and "won"; the guests already there, then blank rows for more; a seat a removed member
 * left stays as a row to keep or untick. Every box is named for its person, since a column of "won" says nothing to a
 * screen reader. A ticked "won" counts as played. In the app only: nothing here is ever published. `titled`: the page
 * around the fields already says "Who played" in its heading, so the legend is kept for a screen reader alone.
 */
export const PlayersFields: FC<{ people: Person[]; players?: PlayerSeat[]; titled?: boolean }> = ({ people, players = [], titled }) => {
  const { t } = useI18n();
  const seated = new Map(players.filter((p) => p.userId !== null).map((p) => [p.userId, p]));
  const guests = players.filter((p) => p.userId === null && p.name !== null);
  const former = players.filter((p) => p.userId === null && p.name === null);
  const guestRows = Math.min(guests.length + GUEST_ROWS, MAX_PLAYERS_PER_PLAY);
  return (
    <fieldset class="players-fields">
      <legend class={titled ? 'sr-only' : undefined}>{t('plays.who')}</legend>
      <ul class="player-rows">
        {people.map((person) => (
          <li>
            <span class="player-name">{person.username}</span>
            <label>
              <input type="checkbox" name="player" value={String(person.id)} checked={seated.has(person.id)} aria-label={t('plays.name_played', { name: person.username })} />
              {t('plays.played')}
            </label>
            <label>
              <input type="checkbox" name="winner" value={String(person.id)} checked={!!seated.get(person.id)?.won} aria-label={t('plays.name_won', { name: person.username })} />
              {t('plays.won')}
            </label>
          </li>
        ))}
        {former.map((seat, n) => (
          <li>
            <span class="player-name muted">{t('plays.former')}</span>
            <label>
              <input type="checkbox" name={`former${n}`} value="1" checked aria-label={t('plays.former_played', { n: n + 1 })} />
              {t('plays.played')}
            </label>
            <label>
              <input type="checkbox" name={`formerWon${n}`} value="1" checked={seat.won} aria-label={t('plays.former_won', { n: n + 1 })} />
              {t('plays.won')}
            </label>
          </li>
        ))}
        {Array.from({ length: guestRows }, (_, n) => (
          <li>
            <input
              class="player-guest"
              name={`guest${n}`}
              value={guests[n]?.name ?? ''}
              maxlength={MAX_GUEST_NAME}
              placeholder={t('plays.guest_placeholder')}
              aria-label={t('plays.guest_name', { n: n + 1 })}
              autocomplete="off"
            />
            <label>
              <input type="checkbox" name={`guestWon${n}`} value="1" checked={!!guests[n]?.won} aria-label={t('plays.guest_won', { n: n + 1 })} />
              {t('plays.won')}
            </label>
          </li>
        ))}
      </ul>
    </fieldset>
  );
};

/** A play's players on one line: each name, a winner's followed by "won" in words — never by colour or weight alone. */
const PlayerNames: FC<{ people: Person[]; players: PlayerSeat[] }> = ({ people, players }) => {
  const { t } = useI18n();
  const former = t('plays.former');
  return (
    <span class="play-players">
      {players.map((seat, i) => (
        <>
          {i ? ', ' : ''}
          {seat.won ? (
            <>
              <strong>{seatName(people, seat, former)}</strong> <span class="play-won">{t('plays.won')}</span>
            </>
          ) : (
            seatName(people, seat, former)
          )}
        </>
      ))}
    </span>
  );
};

/**
 * Plays as a list, newest first: each date, in the ledger's form (2026-09-28), who logged it (for an admin, once the
 * household has more than one member — the logger is kept for auditing, not shown as anyone's history), and Remove for
 * whoever may: the play's logger, or an admin. `htmx` swaps the item page's Plays section on a removal; without it, the
 * form posts and comes back to `back`.
 */
const PlayList: FC<{ item: Item; plays: PlayLine[]; viewer: Viewer; people: Person[]; back?: string }> = ({
  item,
  plays,
  viewer,
  people,
  back,
}) => {
  const { t } = useI18n();
  const base = `/items/${item.id}`;
  const showLogger = viewer.admin && people.length > 1;
  return (
    <ol class="play-log">
      {plays.map((p) => {
        const when = ledgerDate(p.playedOn);
        const action = `${base}/plays/${p.id}/delete${back ? `?back=${encodeURIComponent(back)}` : ''}`;
        return (
          <li>
            <time class="mono" datetime={p.playedOn}>
              {when}
            </time>
            {showLogger ? <span class="muted play-by">{p.loggedBy === viewer.id ? t('plays.by_you') : personName(people, p.loggedBy, t('plays.former'))}</span> : null}
            {p.players?.length ? <PlayerNames people={people} players={p.players} /> : null}
            {/* who played is the household's to fill in, whoever logged the play (§16 #108) — a board game's plays only */}
            {hasPlayers(item.mediaType) ? (
              <a href={`${base}/plays/${p.id}/players${back ? `?back=${encodeURIComponent(back)}` : ''}`} class="play-edit" aria-label={t('plays.players_of', { date: when })}>
                {t('plays.players')}
              </a>
            ) : null}
            {viewer.admin || (p.loggedBy !== null && p.loggedBy === viewer.id) ? (
              <form method="post" action={action} {...(back ? {} : { 'hx-post': action, 'hx-target': '#plays', 'hx-swap': 'outerHTML' })}>
                <button type="submit" class="progress-delete" aria-label={t('plays.remove', { date: when })}>
                  {t('shelf.remove')}
                </button>
              </form>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
};

/**
 * A board game's play log or a record's listening log (§16 #54): how many times the household has played it and when
 * last, "Played" — today, or on the date picked beside it — and the most recent plays. A play is the household's, so
 * there is one count and one list, whoever pressed the button. Swaps itself on every change. An item of another type
 * that has plays (its type changed since) keeps the list, so they can still be seen and removed, but gets no button.
 */
export const PlaysSection: FC<{ item: Item; count: number; plays: PlayLine[]; today: string; viewer: Viewer; people: Person[]; error?: string; tally?: Tally[] }> = ({
  item,
  count,
  plays,
  today,
  viewer,
  people,
  error,
  tally = [],
}) => {
  const { t, n } = useI18n();
  const base = `/items/${item.id}`;
  const last = plays[0];
  return (
    <div class="detail-section" id="plays">
      <p class="eyebrow">{t(item.mediaType === 'vinyl' ? 'plays.listening_log' : 'plays.play_log')}</p>
      {count && last ? (
        <p class="reading-summary">
          {/* the figure in mono, as every count; the words in the running text */}
          <Fill
            text={n('plays.summary', count, { count: '{count}' })}
            with={{
              count: <span class="mono">{count}</span>,
              date: (
                <time class="mono" datetime={last.playedOn}>
                  {ledgerDate(last.playedOn)}
                </time>
              ),
            }}
          />
        </p>
      ) : (
        <p class="reading-summary muted">{t('plays.none')}</p>
      )}
      {error ? <p class="error" role="alert">{error}</p> : null}
      {isPlayable(item.mediaType) ? (
        // pressing Played sends today's date, already in the field; picking another logs that day instead
        <form method="post" action={`${base}/plays`} class="inline-form play-form" hx-post={`${base}/plays`} hx-target="#plays" hx-swap="outerHTML" hx-disabled-elt="find button">
          <button type="submit">{t('plays.log')}</button>
          <label>
            <span class="muted">{t('plays.on')}</span>
            <input type="date" name="date" value={today} max={latestReadDate()} aria-label={t('plays.on_label')} class="mono" required />
          </label>
          {/* optional, and closed: Played stays one tap. Who played can be added here, or on the play afterwards (§16 #108) */}
          {hasPlayers(item.mediaType) ? (
            <details class="play-who">
              <summary>{t('plays.who_question')}</summary>
              <PlayersFields people={people} />
            </details>
          ) : null}
        </form>
      ) : null}
      {plays.length ? <PlayList item={item} plays={plays} viewer={viewer} people={people} /> : null}
      {count > plays.length ? (
        <p class="play-more">
          <a href={`${base}/plays`}>{t('plays.all', { count })}</a>
        </p>
      ) : null}
      {/* each person's plays and wins of this game, from every play — not only the ones listed (§16 #108) */}
      {tally.length ? (
        <div class="data-table play-tally">
          <table>
            <caption class="sr-only">{t('plays.tally_caption')}</caption>
            <thead>
              <tr>
                <th scope="col">{t('plays.tally_player')}</th>
                <th scope="col" class="num">{t('plays.tally_plays')}</th>
                <th scope="col" class="num">{t('plays.tally_wins')}</th>
              </tr>
            </thead>
            <tbody>
              {tally.map((row) => (
                <tr>
                  <th scope="row">{row.userId === null && row.name === null ? t('plays.formers') : seatName(people, row, t('plays.former'))}</th>
                  <td class="num mono">{row.plays}</td>
                  <td class="num mono">{row.wins}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
};

/** Every play of an item, a page at a time, under a heading per year — the plays page, where any play can be removed. */
export const AllPlays: FC<{ item: Item; plays: PlayLine[]; viewer: Viewer; people: Person[]; page: number }> = ({ item, plays, viewer, people, page }) => {
  const years: Array<{ year: string; plays: PlayLine[] }> = [];
  for (const p of plays) {
    const year = p.playedOn.slice(0, 4);
    const group = years.at(-1);
    if (group && group.year === year) group.plays.push(p);
    else years.push({ year, plays: [p] });
  }
  const back = page > 1 ? `plays?page=${page}` : 'plays';
  return (
    <div id="plays">
      {years.map((g) => (
        <div class="detail-section">
          <p class="eyebrow mono">{g.year}</p>
          <PlayList item={item} plays={g.plays} viewer={viewer} people={people} back={back} />
        </div>
      ))}
    </div>
  );
};

type ReviewLine = { id: number; userId: number | null; rating: number | null; review: string | null; reviewedAt: string | null };

/**
 * Everyone's ratings and reviews of an item, each under its writer's name (§16 #43) — inside the app only. The item's
 * own rating and review, the household's summary, are what share pages and connections see, with no name. A review's
 * writer and admins get Edit (rating and text, both empty deletes it) and Delete; admins also Move, to fix a review
 * credited to the wrong person. The viewer's own review is also what the edit form's rating and review fields hold.
 */
export const ReviewsSection: FC<{
  item: Item;
  reviews: ReviewLine[];
  viewer: Viewer;
  people: Person[];
  // a review whose text was refused for its length (§16 #123): its form open, holding what was typed, pointing at the
  // page's alert (`review-error`)
  refused?: { id: number; text: string };
}> = ({ item, reviews, viewer, people, refused }) => {
  const { t } = useI18n();
  const former = t('plays.former');
  const base = `/items/${item.id}`;
  const mineWritten = reviews.some((r) => r.userId === viewer.id);
  return (
    <div class="detail-section" id="reviews">
      <p class="eyebrow">{t('share.ratings_reviews')}</p>
      {reviews.length ? (
        <ol class="member-reviews">
          {reviews.map((r) => {
            const editable = viewer.admin || r.userId === viewer.id;
            const moveTo = viewer.admin ? people.filter((p) => p.id !== r.userId && !reviews.some((o) => o.userId === p.id)) : [];
            const mine = r.userId === viewer.id;
            return (
              <li>
                <p class="review-by">
                  {/* as the Reading section names its readers: "You", in the accent, then the username */}
                  <span class={mine ? 'reviewer reviewer-self' : 'reviewer'}>
                    {mine ? (
                      <>
                        {t('now.you')} <span class="muted">· {personName(people, r.userId, former)}</span>
                      </>
                    ) : (
                      personName(people, r.userId, former)
                    )}
                  </span>
                  {r.rating ? <span class="rating">{stars(r.rating)}</span> : null}
                  {r.reviewedAt ? <span class="mono muted">{ledgerDate(r.reviewedAt)}</span> : null}
                </p>
                {r.review ? <p class="prewrap">{r.review}</p> : null}
                {editable ? (
                  <details class="read-edit" open={refused?.id === r.id}>
                    <summary>{t('item.edit')}</summary>
                    <form method="post" action={`${base}/reviews/${r.id}`} class="review-form">
                      <RatingSelect value={r.rating} label={t('item.rating')} />
                      <textarea name="review" rows={3} aria-label={t('item.review')} maxlength={MAX_REVIEW} {...invalid(refused?.id === r.id && 'refused', 'review-error')}>
                        {refused?.id === r.id ? refused.text : (r.review ?? '')}
                      </textarea>
                      <button type="submit">{t('members.save')}</button>
                    </form>
                    <form
                      method="post"
                      action={`${base}/reviews/${r.id}/delete`}
                      class="inline-form"
                      data-confirm={mine ? t('reviews.delete_mine') : t('reviews.delete_theirs', { name: personName(people, r.userId, former) })}
                    >
                      <button type="submit" class="btn-danger">
                        {t('item.delete')}
                      </button>
                    </form>
                    {moveTo.length ? (
                      <form method="post" action={`${base}/reviews/${r.id}/move`} class="inline-form">
                        <select name="to" aria-label={t('reviews.move_to')}>
                          {moveTo.map((p) => (
                            <option value={String(p.id)}>{p.username}</option>
                          ))}
                        </select>
                        <button type="submit" class="btn">
                          {t('reading.move')}
                        </button>
                      </form>
                    ) : null}
                  </details>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      {!mineWritten ? (
        <p class="muted form-note">
          <Fill text={t(reviews.length ? 'reviews.add_yours' : 'reviews.rate_it')} with={{ edit: <a href={`${base}/edit#rating`}>{t('item.edit')}</a> }} />
        </p>
      ) : null}
    </div>
  );
};

/** Same as NotOwnedPill but clickable — one tap sets copies to 1 in place (htmx),
 *  swapping itself for a MarkNotOwnedButton. No edit form. Authenticated views
 *  only; share pages keep the plain NotOwnedPill. */
export const MarkOwnedButton: FC<{ id: number }> = ({ id }) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      id={`holding-${id}`}
      class="pill ghost pill-btn"
      hx-post={`/items/${id}/mark-owned`}
      hx-swap="outerHTML"
      title={t('pill.mark_owned')}
    >
      {t('pill.not_owned')}
    </button>
  );
};

/** The reverse of MarkOwnedButton — one tap sets copies to 0 (a reading-log
 *  entry, same as the "Log — not owned" add action), swapping itself back for
 *  a MarkOwnedButton. Any copy count above 1 is not preserved by this quick
 *  toggle — same as MarkOwnedButton always landing on exactly 1, adjusting a
 *  specific copy count is still an edit-form job. Reuses the "done" treatment
 *  (same indigo as a Completed status pill) as the positive/success color —
 *  the palette has no green (CLAUDE.md). */
export const MarkNotOwnedButton: FC<{ id: number }> = ({ id }) => {
  const { t } = useI18n();
  return (
    <button
      type="button"
      id={`holding-${id}`}
      class="pill done pill-btn"
      hx-post={`/items/${id}/mark-not-owned`}
      hx-swap="outerHTML"
      title={t('pill.mark_not_owned')}
    >
      {t('pill.owned')}
    </button>
  );
};

/** A real multi-copy count: shown, never toggled. The quick action only knows how
 *  to land on 0 or 1, so offering it here would silently discard a number someone
 *  recorded — and `copies` round-trips through /export.csv. Adjusting it stays an
 *  edit-form job. */
export const CopiesPill: FC<{ copies: number }> = ({ copies }) => {
  const { t } = useI18n();
  return (
    <span class="pill" title={t('pill.copies_title')}>
      {t('pill.copies', { count: copies })}
    </span>
  );
};

/** The Holding column/row: whichever toggle button matches current copies, or a
 *  plain count for items held in more than one copy. */
export const HoldingPill: FC<{ item: Item }> = ({ item }) =>
  item.copies > 1 ? (
    <CopiesPill copies={item.copies} />
  ) : item.copies === 1 ? (
    <MarkNotOwnedButton id={item.id} />
  ) : (
    <MarkOwnedButton id={item.id} />
  );

/** A plain calendar day as UTC milliseconds, or null — "2026-02-30" too, which Date.UTC would roll into March. */
function utcDay(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(t).toISOString().slice(0, 10) === value ? t : null;
}

/** Whole days from lending to return — 0 for a book back the same day — or null when a date isn't a plain day. */
export function loanDays(loanedOn: string, returnedOn: string): number | null {
  const [a, b] = [utcDay(loanedOn), utcDay(returnedOn)];
  if (a === null || b === null) return null;
  const days = Math.round((b - a) / 86_400_000);
  return days >= 0 ? days : null;
}

const loanLength = ({ t, n }: Translator, days: number | null) => (days === null ? '—' : days === 0 ? t('lentbefore.same_day') : n('lentbefore.days', days));

/** A past loan's borrower: "household (their member)" for a loan to a connection, else as it was lent. */
const pastBorrower = (l: PastLoan) => (l.household && l.member ? `${l.household} (${l.member})` : l.borrower);

/**
 * "Lent before" on an item's page: its returned loans, newest first, the longest history cut to its latest few
 * with the rest counted. Loans still out stay in the Circulation box above. Nothing at all without a past loan.
 * In-app only: loans and borrowers are never on share pages or sent to connections (ARCH.md §9).
 */
export const LendingHistory: FC<{ loans: PastLoan[]; total: number }> = ({ loans, total }) => {
  const i18n = useI18n();
  const { t } = i18n;
  if (!loans.length) return null;
  const earlier = total - loans.length;
  return (
    <div class="detail-section lending-history">
      <p class="eyebrow">{t('lentbefore.title')}</p>
      <ol class="loan-history">
        {loans.map((l) => (
          <li>
            <strong>{pastBorrower(l)}</strong>
            <span class="mono">
              {l.loanedOn} → {l.returnedOn}
            </span>
            <span class="mono muted">{loanLength(i18n, loanDays(l.loanedOn, l.returnedOn))}</span>
          </li>
        ))}
      </ol>
      {earlier > 0 ? <p class="muted loan-history-more">{t('lentbefore.earlier', { count: earlier })}</p> : null}
    </div>
  );
};

export const Cover: FC<{ coverKey: string | null; title: string; mediaType: MediaType }> = ({
  coverKey,
  title,
  mediaType,
}) =>
  coverKey ? (
    <img class="cover-img" src={`/covers/${coverKey}`} alt={useI18n().t('cover.alt', { title })} loading="lazy" data-fallback={mediaType} />
  ) : (
    <CoverFallback type={mediaType} title={title} />
  );

export const ItemCard: FC<{ item: Item; onLoan?: boolean; href?: string; wanted?: boolean; borrowed?: boolean }> = ({ item, onLoan, href, wanted, borrowed }) => (
  <a href={href ?? `/items/${item.id}`} class="item-card">
    <div class="item-cover">
      <Cover coverKey={item.coverKey} title={item.title} mediaType={item.mediaType} />
    </div>
    <div class="item-meta">
      <strong>{item.title}</strong>
      {item.creators ? <small>{item.creators}</small> : null}
      <span class="mline">
        <small class="acc-no">{accNo(item.id)}</small>
        {item.rating ? <span class="rating">{stars(item.rating)}</span> : null}
        {item.rereading ? <RereadingPill /> : null}
        {item.copies === 0 ? <NotOwnedPill /> : null}
        {item.copies === 0 && wanted ? <WantedPill /> : null}
        {item.copies === 0 && borrowed ? <BorrowedPill /> : null}
        {onLoan ? <span class="pill lent">{useI18n().t('pill.lent')}</span> : null}
      </span>
    </div>
  </a>
);

/**
 * The Overview's "Read next" card (ARCH.md §16 #46): one book the signed-in member hasn't finished and isn't reading,
 * or a line saying there's none. "Start reading" is the book page's own start route, posted without htmx, so it opens
 * the member's read and lands on the book. "Another" asks the Overview for a new pick without this one; htmx swaps the
 * card inside #read-next, and puts focus back on the new "Another" by its id. Without htmx it reloads the Overview.
 */
export const ReadNextCard: FC<{ pick: (Pick<Item, 'id' | 'title' | 'creators' | 'coverKey' | 'copies' | 'mediaType'> & { wanted?: boolean }) | null }> = ({
  pick,
}) => {
  const { t } = useI18n();
  return pick ? (
    <div class="panel read-next">
      {/* the title below is the link a reader or keyboard uses; the cover is a second, larger target for a pointer */}
      <a href={`/items/${pick.id}`} class="read-next-cover" tabindex={-1} aria-hidden="true">
        <Cover coverKey={pick.coverKey} title={pick.title} mediaType={pick.mediaType} />
      </a>
      <div class="read-next-body">
        <a href={`/items/${pick.id}`} class="read-next-title">
          {pick.title}
        </a>
        {pick.creators ? <p class="read-next-by">{pick.creators}</p> : null}
        <p class="read-next-line">
          <small class="acc-no">{accNo(pick.id)}</small>
        </p>
        {/* a book nobody here owns is still a fair pick — but the card says so plainly, not only in a faint pill */}
        {pick.copies === 0 ? (
          <p class="read-next-line read-next-unowned">
            <NotOwnedPill />
            {pick.wanted ? <WantedPill /> : null}
            <span>{t('readnext.no_copy')}</span>
          </p>
        ) : null}
        <div class="read-actions">
          <form method="post" action={`/items/${pick.id}/reads/start`}>
            <button type="submit">{t('readnext.start')}</button>
          </form>
          <form method="get" action="/" hx-get="/" hx-target="#read-next" hx-swap="innerHTML">
            <input type="hidden" name="not" value={String(pick.id)} />
            <button type="submit" class="btn" id="read-next-another">
              {t('readnext.another')}
            </button>
          </form>
        </div>
      </div>
    </div>
  ) : (
    <p class="muted read-next-empty">{t('readnext.empty')}</p>
  );
};

/**
 * The covers view. `selectable` gives each card a checkbox for bulk edit (§16 #47), beside the card's link rather than
 * inside it — an input inside an <a> is invalid HTML — and a "select all on this page" line above the grid.
 */
export const ItemGrid: FC<{ items: Item[]; onLoanIds?: Set<number>; wantedIds?: Set<number>; borrowedIds?: Set<number>; selectable?: boolean }> = ({
  items,
  onLoanIds,
  wantedIds,
  borrowedIds,
  selectable,
}) =>
  selectable ? (
    <>
      <div class="pick-tools">
        {/* a touch screen has no hover to bring the checkboxes out: this does (app.js works it, app.css shows it only there).
            needs-js, not `hidden`: with a script the tools are in the first paint, so the covers below don't drop by
            their height when app.js arrives (§16 #137); without one app.css keeps them away. */}
        <button type="button" class="btn pick-mode needs-js" data-pick-mode aria-pressed="false">
          {useI18n().t('table.select_mode')}
        </button>
        <PickAll label />
      </div>
      <div class="item-grid pick-grid">
        {items.map((item) => (
          <div class="pick-cell">
            <ItemCard item={item} onLoan={onLoanIds?.has(item.id)} wanted={wantedIds?.has(item.id)} borrowed={borrowedIds?.has(item.id)} />
            {/* the label is the bigger tap target; its words are the ones the box is named by */}
            <label class="pick">
              <PickBox id={item.id} title={item.title} />
              <span class="sr-only">{useI18n().t('table.select', { title: item.title })}</span>
            </label>
          </div>
        ))}
      </div>
    </>
  ) : (
    <div class="item-grid">
      {items.map((item) => (
        <ItemCard item={item} onLoan={onLoanIds?.has(item.id)} wanted={wantedIds?.has(item.id)} borrowed={borrowedIds?.has(item.id)} />
      ))}
    </div>
  );

/**
 * Columns the reader can turn off. Title is deliberately absent — a row has to
 * stay identifiable. `key` doubles as the `col-*` cell class and the token stored
 * in localStorage, so nothing has to stay in sync by hand.
 */
export const TABLE_COLUMNS = [
  { key: 'type', label: 'Type' },
  { key: 'shelf', label: 'Shelf' },
  { key: 'year', label: 'Year' },
  { key: 'completed', label: 'Completed' },
  { key: 'rating', label: 'Rating' },
  { key: 'status', label: 'Status' },
  { key: 'holding', label: 'Holding' },
  { key: 'tags', label: 'Tags' },
  { key: 'acc', label: 'Accession no.' },
] as const;

export type ColumnKey = (typeof TABLE_COLUMNS)[number]['key'];

/**
 * The Columns dropdown. Checkboxes carry no `name`, so they never join the
 * surrounding GET filter form — this is a client-side display preference, not a
 * query. app.js reads them, writes localStorage, and flips `data-hide-cols` on
 * <html>; with JS off the menu simply does nothing and every column stays put.
 */
export const ColumnsMenu: FC<{ available: readonly ColumnKey[] }> = ({ available }) => {
  const { t } = useI18n();
  return (
    <details class="filter" id="columns-menu">
      <summary>{t('columns.label')}</summary>
      <div class="filter-menu">
        {TABLE_COLUMNS.filter((c) => available.includes(c.key)).map((c) => (
          <label>
            <input type="checkbox" data-col={c.key} checked />
            {t(`column.${c.key}`)}
          </label>
        ))}
      </div>
    </details>
  );
};

// ---- bulk edit's selection (ARCH.md §16 #47; the bar itself is in views/bulk.tsx) ----

/** The id of the bar's form, which every checkbox names. */
export const BULK_FORM = 'bulk';

/** One item's checkbox. */
export const PickBox: FC<{ id: number; title: string }> = ({ id, title }) => (
  <input type="checkbox" class="bulk-pick" name="id" value={String(id)} form={BULK_FORM} aria-label={useI18n().t('table.select', { title })} />
);

/** Select all on this page. It needs JavaScript: `needs-js` keeps it away without one (app.css), and in the first paint with one. */
export const PickAll: FC<{ label?: boolean }> = ({ label }) =>
  label ? (
    <label class="bulk-all needs-js">
      <input type="checkbox" data-bulk-all />
      {useI18n().t('table.select_all')}
    </label>
  ) : (
    <input type="checkbox" data-bulk-all aria-label={useI18n().t('table.select_all')} class="needs-js" />
  );

/** The columns a shelf's table sorts by from their headers. */
export type SortColumn = 'title' | 'completed' | 'rating';

/** The default library view: a proper registry table. */
export const ItemTable: FC<{
  items: Item[];
  onLoanIds?: Set<number>;
  wantedIds?: Set<number>;
  borrowedIds?: Set<number>; // borrowed from someone (§16 #82)
  tagsMap?: Map<number, string[]>;
  libraryNames?: Map<number, string>;
  /** A checkbox per row, and select-all in the header, for bulk edit (§16 #47). */
  selectable?: boolean;
  /** A shelf's table: the Title, Completed and Rating headers sort by their column (§16 #137) — `sort` is the order now,
   *  `sortHref` the page in another. A phone's list shows the plain names; its sort is in Filters. */
  sort?: string;
  sortHref?: (sort: SortColumn) => string;
}> = ({ items, onLoanIds, wantedIds, borrowedIds, tagsMap, libraryNames, selectable, sort, sortHref }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const heading = (column: SortColumn, label: string) =>
    sortHref ? (
      <>
        <a href={sortHref(column)} class="th-sort">
          {label}
        </a>
        <span class="th-plain">{label}</span>
      </>
    ) : (
      label
    );
  // a title sorts A to Z; a rating and a finish, highest and latest first
  const sorted = (column: SortColumn) => (sortHref && sort === column ? (column === 'title' ? 'ascending' : 'descending') : undefined);
  return (
  // item-table: on a phone each row becomes a line of the list — cover, title, then its pills under it (app.css)
  <div class={selectable ? 'data-table item-table selectable' : 'data-table item-table'}>
    <table>
      <thead>
        <tr>
          {selectable ? (
            <th class="col-pick">
              <PickAll />
            </th>
          ) : null}
          <th class="col-title" aria-sort={sorted('title')}>
            {heading('title', t('column.title'))}
          </th>
          <th class="col-type">{t('column.type')}</th>
          {libraryNames ? <th class="hide-sm col-shelf">{t('column.shelf')}</th> : null}
          <th class="hide-sm col-year">{t('column.year')}</th>
          <th class="hide-sm col-completed" aria-sort={sorted('completed')}>
            {heading('completed', t('column.completed'))}
          </th>
          <th class="col-rating" aria-sort={sorted('rating')}>
            {heading('rating', t('column.rating'))}
          </th>
          <th class="col-status">{t('column.status')}</th>
          <th class="col-holding">{t('column.holding')}</th>
          {tagsMap ? <th class="hide-sm col-tags">{t('column.tags')}</th> : null}
          <th class="hide-sm col-acc">{t('column.acc_short')}</th>
        </tr>
      </thead>
      <tbody>
        {items.map((item) => (
          <tr>
            {selectable ? (
              <td class="col-pick">
                <PickBox id={item.id} title={item.title} />
              </td>
            ) : null}
            <td class="col-title">
              <span class="cell-title">
                {item.coverKey ? (
                  <img class="thumb" src={`/covers/${item.coverKey}`} alt="" loading="lazy" data-fallback={item.mediaType} />
                ) : (
                  <span class="thumb-fallback" aria-hidden="true">
                    <MediaGlyph type={item.mediaType} />
                  </span>
                )}
                <span class="t">
                  <a href={`/items/${item.id}`} title={item.title}>
                    {item.title}
                  </a>
                  {item.creators ? <small>{item.creators}</small> : null}
                </span>
              </span>
            </td>
            <td class="num col-type">{mediaLabel(i18n, item.mediaType)}</td>
            {libraryNames ? <td class="num hide-sm col-shelf">{libraryNames.get(item.libraryId) ?? ''}</td> : null}
            <td class="num hide-sm col-year">{yearOf(item.published)}</td>
            <td class="date hide-sm col-completed">
              {/* a game or record has no reading status, so no finish to date */}
              {isPlayable(item.mediaType) ? <span class="muted">—</span> : (item.completedOn ?? <span class="muted">—</span>)}
              {/* the last finish, and how many there have been once there's more than one (§16 #41) */}
              {item.readCount > 1 && !isPlayable(item.mediaType) ? (
                <span class="muted read-count" title={t('table.finished_times', { count: item.readCount })}> ×{item.readCount}</span>
              ) : null}
            </td>
            <td class="col-rating">{item.rating ? <span class="rating">{stars(item.rating)}</span> : <span class="muted">—</span>}</td>
            <td class="col-status">
              <StatusPills item={item} shelf={item.libraryId} />{' '}
              {onLoanIds?.has(item.id) ? (
                <a class="pill lent" href="/loans">
                  {t('pill.lent')}
                </a>
              ) : null}
            </td>
            {/* owned-only: a phone's list leaves this cell out (§16 #103) — decided here, as rendered, so a toggle
                swapped in by a tap stays in sight with focus on it */}
            <td class={item.copies === 1 ? 'col-holding owned-only' : 'col-holding'}>
              <HoldingPill item={item} />
              {item.copies === 0 && wantedIds?.has(item.id) ? (
                <>
                  {' '}
                  <WantedPill />
                </>
              ) : null}
              {item.copies === 0 && borrowedIds?.has(item.id) ? (
                <>
                  {' '}
                  <BorrowedPill />
                </>
              ) : null}
            </td>
            {tagsMap ? (
              <td class="hide-sm col-tags">
                {(tagsMap.get(item.id) ?? []).slice(0, 3).map((t) => (
                  <a href={`/tags/${encodeURIComponent(t)}`} class="tag">
                    {t}
                  </a>
                ))}
              </td>
            ) : null}
            <td class="hide-sm col-acc">
              <span class="acc-no">{accNo(item.id)}</span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
  );
};

/**
 * A reading goal where it stands (§16 #49): "14 of 24", its pace — on pace, N behind pace, N ahead of pace, reached —
 * and a bar with a tick where a year-long pace stands today. The bar is hidden from assistive tech, so a line under it
 * says in words what the tick is and that pace runs from 1 January (a goal set in September starts behind it).
 * Counts are the registrar's voice, so monospace; the pace is a pill.
 */
export const GoalMeter: FC<{ count: number; target: number; year: number; today: string }> = ({ count, target, year, today }) => {
  const { t, n } = useI18n();
  const pace = goalPace(count, target, year, today);
  const tick = pace.state === 'reached' ? null : pacePercent(year, today);
  const pill =
    pace.state === 'reached'
      ? 'pill reached'
      : pace.state === 'on_track' || pace.state === 'ahead'
        ? 'pill done'
        : pace.state === 'behind'
          ? 'pill behind'
          : 'pill';
  return (
    <div class="goal-meter">
      <p class="goal-line">
        <span class="goal-count">{t('goal.of', { count, target })}</span>{' '}
        <span class="muted mono">{n('goal.books', target)}</span>{' '}
        <span class={pill}>{t(`goal.pace.${pace.state}`, { count: 'by' in pace ? pace.by : 0 })}</span>
      </p>
      {/* the count and the pace are in words just above, and the tick in words just below */}
      <div class="goal-track" aria-hidden="true">
        <div class="progress-track">
          <ProgressFill percent={goalPercent(count, target)} />
        </div>
        {tick !== null ? <PaceTick percent={tick} title={t('goal.tick')} /> : null}
      </div>
      {tick !== null ? <p class="goal-note">{t('goal.note')}</p> : null}
    </div>
  );
};

/** A count and what it counts. With `href` the whole tile is a link to what it counted (§16 #137). */
export const Stat: FC<{ n: number | string; label: string; warn?: boolean; detail?: string; href?: string }> = ({ n, label, warn, detail, href }) => {
  // spans, so the same three lines are valid inside a link as inside a <div>
  const body = (
    <>
      <span class={warn ? 'stat-n warn' : 'stat-n'}>{typeof n === 'number' ? formatCount(n) : n}</span>
      <span class="stat-label">{label}</span>
      {detail ? <span class="stat-detail">{detail}</span> : null}
    </>
  );
  return href ? (
    <a class="stat" href={href}>
      {body}
    </a>
  ) : (
    <div class="stat">{body}</div>
  );
};

/** `label` names it where no <label> wraps it (a review's own Edit form). */
const RatingSelect: FC<{ value: number | null | undefined; label?: string }> = ({ value, label }) => (
  <select name="rating" aria-label={label}>
    <option value="" selected={!value}>
      {useI18n().t('reviews.no_rating')}
    </option>
    {Array.from({ length: 10 }, (_, i) => i + 1).map((n) => (
      <option value={String(n)} selected={value === n}>
        {stars(n)} ({n / 2})
      </option>
    ))}
  </select>
);

/**
 * Shared by manual add and edit. Its status, dates, rating and review are the person filling it in's own (§16 #43):
 * `item` carries theirs, not the household's. `perMember` — a household of more than one — says so on the labels.
 */
export const ItemForm: FC<{
  libraries: Library[];
  action: string;
  submitLabel: string;
  // editing: a way back to the item without saving, beside Save (§16 #137)
  cancelHref?: string;
  item?: Item | null;
  tags?: string[];
  selectedLibraryId?: number;
  error?: string;
  /** The error is about this field's text — its `name` — which is longer than the field takes (§16 #123). */
  errorField?: string | null;
  /** The error is the cover URL's: Discogs' image, which is never stored (§16 #67). */
  coverError?: boolean;
  photoError?: boolean; // the photo on the form isn't a picture that can be kept (§16 #73)
  // what a refused form sends back, so nothing typed is lost
  coverUrl?: string;
  removeCover?: boolean;
  perMember?: boolean;
  // the item's series as the form shows it — typed text, so a refused form gives back what was sent (§16 #52)
  series?: { name: string; number: string } | null;
  // every series' name, offered as the series field is typed
  seriesNames?: string[];
  // the purchase price field (§16 #61): the household's currency (null: none set yet) and whether the viewer can set one
  money?: PriceFieldProps;
  // "also held as" (§16 #75): the item's lines, or what a refused form sent back
  editions?: EditionDraft[];
  // the household's default language (§16 #76): what a new item's Language field starts on, and what a NULL reads as
  language?: string;
  // the household's custom fields (§16 #95), the item's values (or what a refused form sent back), and the field a
  // refusal names
  customFields?: CustomField[];
  custom?: CustomValues;
  customErrorField?: number | null;
}> = ({ libraries, action, submitLabel, cancelHref, item, tags, selectedLibraryId, error, errorField, coverError, photoError, coverUrl, removeCover, perMember, series, seriesNames, money, editions, language, customFields, custom, customErrorField }) => {
  const i18n = useI18n();
  const { t } = i18n;
  // a book being read again: status and dates describe its last finish, and the re-read is managed on its page
  const readingLocked = item?.mediaType === 'book' && !!item?.rereading;
  // a game or record takes plays, not reads: its form shows no status or reading dates (the Add form's type is picked
  // in the form itself, so only an edit knows)
  const noReading = !!item && isPlayable(item.mediaType);
  // A book finished before: the form edits that finish, so it offers Completed only — reading it again, or a stop, is
  // done on its page (the route refuses the rest). A book with reads can't be made not started from here either. The
  // status the form was sent with is always offered, so a refused form shows what was chosen.
  const shown = item?.status ?? 'not_started';
  const finishedBook = item?.mediaType === 'book' && (item?.readCount ?? 0) > 0;
  const offered = (st: ItemStatus) =>
    st === shown || (finishedBook ? st === 'completed' : st !== 'not_started' || shown === 'not_started' || item?.mediaType !== 'book');
  // reviewed_in gets its own field; the advanced JSON box shows everything else
  const details = parseDetails(item?.details);
  const reviewedIn = Array.isArray(details['reviewed_in']) ? (details['reviewed_in'] as string[]) : [];
  delete details['reviewed_in'];
  // a text field's limit, as a help before anything is sent (the server's check is the rule — and counts characters,
  // where a browser counts UTF-16 units), and the mark of the one a refusal is about (§16 #123)
  const text = (name: string, max: number) => ({ maxlength: max, ...invalid(errorField === name && error, 'item-form-error') });
  // a refusal about a text's length is about that field alone: status and dates aren't what was wrong
  const readError = errorField ? undefined : error;
  return (
  <form method="post" action={action} class="form-card" enctype="multipart/form-data">
    {/* the form refuses only a read that doesn't add up: status and dates point at the reason */}
    {error ? (
      <p class="error" role="alert" id="item-form-error">
        {error}
      </p>
    ) : null}
    <div class="grid">
      <label>
        {t('item.shelf')}
        <select name="libraryId" required>
          {libraries.map((l) => (
            <option value={String(l.id)} selected={(item?.libraryId ?? selectedLibraryId) === l.id}>
              {l.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('item.type')}
        <select name="mediaType">
          {MEDIA_TYPES.map((type) => (
            <option value={type} selected={(item?.mediaType ?? 'book') === type}>
              {mediaLabel(i18n, type)}
            </option>
          ))}
        </select>
      </label>
    </div>
    <label>
      {t('column.title')}
      <input name="title" required value={item?.title ?? ''} {...text('title', ITEM_TEXT_LIMITS.title)} />
    </label>
    <label>
      {t('itemform.creators')} <small>{t('itemform.creators_hint')}</small>
      <input name="creators" value={item?.creators ?? ''} {...text('creators', ITEM_TEXT_LIMITS.creators)} />
    </label>
    <div class="grid series-fields">
      <label>
        {t('item.series')} <small>{t('itemform.optional')}</small>
        <input name="seriesName" value={series?.name ?? ''} list="series-names" autocomplete="off" placeholder="The Expanse" {...text('seriesName', MAX_SERIES_NAME)} />
      </label>
      <label>
        {t('itemform.series_number')}
        <input
          name="seriesNumber"
          value={series?.number ?? ''}
          inputmode="decimal"
          pattern="#?\s*\d{1,4}(\.\d{1,2})?"
          title={t('itemform.series_number_title')}
          placeholder="3"
        />
      </label>
    </div>
    {seriesNames?.length ? (
      <datalist id="series-names">
        {seriesNames.map((n) => (
          <option value={n} />
        ))}
      </datalist>
    ) : null}
    <div class="grid">
      <label>
        {t('itemform.isbn13')}
        <input name="isbn13" value={item?.isbn13 ?? ''} inputmode="numeric" {...text('isbn13', ITEM_TEXT_LIMITS.isbn13)} />
      </label>
      <label>
        {t('item.isbn10')}
        <input name="isbn10Upc" value={item?.isbn10Upc ?? ''} {...text('isbn10Upc', ITEM_TEXT_LIMITS.isbn10Upc)} />
      </label>
    </div>
    <div class="grid">
      <label>
        {t('item.language')}
        <select name="language">
          {LANGUAGES.map((l) => (
            <option value={l.code} selected={l.code === (item?.language ?? language ?? DEFAULT_LANGUAGE)}>
              {l.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('itemform.original_title')} <small>{t('itemform.original_title_hint')}</small>
        <input name="originalTitle" value={item?.originalTitle ?? ''} {...text('originalTitle', ITEM_TEXT_LIMITS.originalTitle)} />
      </label>
      <label>
        {t('itemform.publisher')}
        <input name="publisher" value={item?.publisher ?? ''} {...text('publisher', ITEM_TEXT_LIMITS.publisher)} />
      </label>
      <label>
        {t('item.published')}
        <input name="published" value={item?.published ?? ''} placeholder={t('itemform.published_placeholder')} {...text('published', ITEM_TEXT_LIMITS.published)} />
      </label>
      <label>
        {t('item.length')} <small>{t('itemform.length_hint')}</small>
        <input name="length" value={item?.length?.toString() ?? ''} inputmode="numeric" />
      </label>
    </div>
    <FormatsFields mediaType={item?.mediaType ?? 'book'} formats={formatsOf(item ?? {})} />
    <label>
      {t('itemform.description')}
      <textarea name="description" rows={4} {...text('description', ITEM_TEXT_LIMITS.description)}>
        {item?.description ?? ''}
      </textarea>
    </label>
    {noReading ? (
      // a game or record has no reading status to show or pick: what it has goes back as it came, untouched
      <>
        <input type="hidden" name="status" value={item?.status ?? 'not_started'} />
        <input type="hidden" name="beganOn" value={item?.beganOn ?? ''} />
        <input type="hidden" name="completedOn" value={item?.status === 'in_progress' ? '' : (item?.completedOn ?? '')} />
      </>
    ) : null}
    <div class="grid">
      {noReading ? null : (
        <label>
          {t(perMember ? 'itemform.your_status' : 'item.status')}
          <select name="status" disabled={readingLocked} {...invalid(readError, 'item-form-error')}>
            {/* only what a read can become from here (`offered`, §16 #41) */}
            {ITEM_STATUSES.filter(offered).map((st) => (
              <option value={st} selected={(item?.status ?? 'not_started') === st}>
                {statusLabel(i18n, st)}
              </option>
            ))}
          </select>
        </label>
      )}
      {/* #rating: where "Rate or review it from Edit" lands (§16 #137) */}
      <label id="rating">
        {t(perMember ? 'itemform.your_rating' : 'item.rating')}
        <RatingSelect value={item?.rating} />
      </label>
      <label>
        {t('item.copies')} <small>{t('itemform.copies_hint')}</small>
        <input name="copies" value={item?.copies?.toString() ?? '1'} inputmode="numeric" />
      </label>
    </div>
    {noReading ? null : (
      <div class="grid">
        <label>
          {t('item.began')}
          <input type="date" name="beganOn" value={item?.beganOn ?? ''} disabled={readingLocked} {...invalid(readError, 'item-form-error')} />
        </label>
        <label>
          {t('item.completed')}
          {/* an open read has no end: the date shown for a book in progress is always blank */}
          <input
            type="date"
            name="completedOn"
            value={item?.status === 'in_progress' ? '' : (item?.completedOn ?? '')}
            disabled={readingLocked}
            {...invalid(readError, 'item-form-error')}
          />
        </label>
      </div>
    )}
    {finishedBook && !readingLocked ? (
      <p class="muted form-note">
        {t('itemform.finished_note')}
      </p>
    ) : null}
    {readingLocked ? (
      <p class="muted form-note">
        {t('itemform.rereading_note')}
      </p>
    ) : null}
    {perMember ? (
      <p class="muted form-note">
        {t(noReading ? 'itemform.yours_note_play' : 'itemform.yours_note')}
      </p>
    ) : null}
    {isRecord(item?.mediaType) ? <GradeFields media={item?.mediaCondition ?? null} sleeve={item?.sleeveCondition ?? null} /> : null}
    <label>
      {t('column.tags')} <small>{t('itemform.tags_hint')}</small>
      <input name="tags" value={tags?.join(', ') ?? ''} {...invalid(errorField === 'tags' && error, 'item-form-error')} />
    </label>
    <label>
      {t('item.location')} <small>{t('itemform.location_hint')}</small>
      <input name="location" value={item?.location ?? ''} placeholder={t('itemform.location_placeholder')} autocomplete="off" {...text('location', ITEM_TEXT_LIMITS.location)} />
    </label>
    <CustomFieldInputs fields={customFields ?? []} values={custom ?? {}} error={error} errorField={customErrorField ?? null} />
    {money ? <PriceField {...money} item={item} /> : null}
    <label>
      {t(perMember ? 'itemform.your_review' : 'item.review')}
      <textarea name="review" rows={3} {...text('review', ITEM_TEXT_LIMITS.review)}>
        {item?.review ?? ''}
      </textarea>
    </label>
    <label>
      {t('detail.reviewed_in')} <small>{t('itemform.reviewed_in_hint')}</small>
      <textarea name="reviewedIn" rows={2}>
        {reviewedIn.join('\n')}
      </textarea>
    </label>
    <label>
      {t('itemform.private_notes')} <small>{t('itemform.private_notes_hint')}</small>
      <textarea name="notes" rows={3} {...text('notes', ITEM_TEXT_LIMITS.notes)}>
        {item?.notes ?? ''}
      </textarea>
    </label>
    <label>
      {t('itemform.cover_url')} <small>{t('itemform.cover_url_hint')}</small>
      <input name="coverUrl" placeholder="https://…" value={coverUrl ?? ''} {...invalid(coverError && error, 'item-form-error')} />
    </label>
    <CoverPhotoField invalid={invalid(photoError && error, 'item-form-error')} />
    {item?.coverKey ? (
      <label>
        <input type="checkbox" name="removeCover" value="1" checked={!!removeCover} /> {t('itemform.remove_cover')}
      </label>
    ) : null}
    <EditionsFields mediaType={item?.mediaType ?? 'book'} editions={editions ?? []} />
    <details open={errorField === 'details'}>
      <summary>{t('itemform.details_advanced')}</summary>
      <textarea name="details" rows={3} aria-label={t('itemform.details_json')} {...text('details', MAX_DETAILS_JSON)}>
        {JSON.stringify(details)}
      </textarea>
    </details>
    {cancelHref ? (
      <div class="form-end">
        <button type="submit">{submitLabel}</button>
        <a href={cancelHref} class="btn btn-quiet">
          {t('itemform.cancel')}
        </a>
      </div>
    ) : (
      <button type="submit">{submitLabel}</button>
    )}
  </form>
  );
};

/**
 * Private notes, with the web addresses in them as links (§16 #137): a note often holds where something was bought
 * or read about. Only http(s), only what parses as an address; the rest stays text, escaped as any other. In the app
 * only — notes are never on a share page — and a link leaves with no referrer, so the site learns nothing of the page.
 */
/**
 * The address at the start of a run of non-space text: a sentence's own full stop, comma or danda after it is not the
 * address's, and neither is a closing bracket the address never opened — "(see https://x.example/a)" ends at the a,
 * while https://en.wikipedia.org/wiki/Dune_(novel) keeps its bracket.
 */
export function addressIn(run: string): string {
  const count = (s: string, ch: string) => s.split(ch).length - 1;
  let url = run;
  for (;;) {
    const last = url.at(-1);
    if (last === undefined) break;
    if ('.,;:!?।॥。、…\'"’”»'.includes(last)) url = url.slice(0, -1);
    else if (last === ')' && count(url, ')') > count(url, '(')) url = url.slice(0, -1);
    else if (last === ']' && count(url, ']') > count(url, '[')) url = url.slice(0, -1);
    else break;
  }
  return url;
}

export const LinkedText: FC<{ text: string }> = ({ text }) => (
  <>
    {text.split(/(https?:\/\/[^\s<>"']+)/).map((part, i) => {
      if (i % 2 === 0) return part;
      const url = addressIn(part);
      if (!URL.canParse(url)) return part;
      return (
        <>
          <a href={url} target="_blank" rel="noopener noreferrer">
            {url}
          </a>
          {part.slice(url.length)}
        </>
      );
    })}
  </>
);

/**
 * The household's custom fields on the item form (§16 #95), each labelled by its name: a text input, a checkbox or a
 * date input by its kind. The hidden marker says the form carried them, so a form without it — a scan's or a search
 * result's add, one opened before any field existed — leaves an item's values as they are. Nothing when there are none.
 */
export const CustomFieldInputs: FC<{ fields: CustomField[]; values: CustomValues; error?: string; errorField: number | null }> = ({ fields, values, error, errorField }) => {
  const { t } = useI18n();
  if (!fields.length) return null;
  return (
    <fieldset class="custom-fields">
      <legend>
        {t('itemform.fields')} <small class="muted">{t('itemform.fields_hint')}</small>
      </legend>
      <input type="hidden" name={CUSTOM_FORM_MARKER} value="1" />
      {fields.map((f) => {
        const v = values[String(f.id)];
        const mark = invalid(errorField === f.id && error, 'item-form-error');
        const shared = f.onShares ? <small> {t('itemform.field_on_shares')}</small> : null;
        if (f.kind === 'bool') {
          return (
            <label class="inline-check">
              <input type="checkbox" name={customInputName(f.id)} value="1" checked={v === true} {...mark} /> {f.name}
              {shared}
            </label>
          );
        }
        return (
          <label>
            {f.name}
            {shared}
            {f.kind === 'date' ? (
              <input type="date" name={customInputName(f.id)} value={typeof v === 'string' ? v : ''} {...mark} />
            ) : (
              <input name={customInputName(f.id)} value={typeof v === 'string' ? v : ''} maxlength={MAX_CUSTOM_TEXT} autocomplete="off" {...mark} />
            )}
          </label>
        );
      })}
    </fieldset>
  );
};

/**
 * An item's custom values (§16 #95), each by its field's name, in the `.props` ledger: on the item page every field
 * with a value; on a share page only what toPublicItem() let through — the fields switched on for share pages.
 * A ticked yes/no reads "Yes"; a date is data, so monospace. Nothing when there are none.
 */
export const CustomProps: FC<{ entries: Array<{ name: string; kind: CustomKind; value: CustomValue }> }> = ({ entries }) => {
  const { t } = useI18n();
  return entries.length ? (
    <div class="detail-section custom-props">
      <p class="eyebrow">{t('itemform.fields')}</p>
      <dl class="props">
        {entries.map((e) => (
          <>
            <dt>{e.name}</dt>
            <dd class={e.kind === 'date' ? 'mono' : undefined}>{e.value === true ? t('itemform.yes') : e.value}</dd>
          </>
        ))}
      </dl>
    </div>
  ) : null;
};

/** What a candidate's save form posts to POST /items: its details as the provider gave them. */
const CandidateFields: FC<{ candidate: Candidate }> = ({ candidate }) => (
  <>
    <input type="hidden" name="mediaType" value={candidate.mediaType} />
    <input type="hidden" name="title" value={candidate.title} />
    <input type="hidden" name="creators" value={candidate.creators ?? ''} />
    <input type="hidden" name="publisher" value={candidate.publisher ?? ''} />
    <input type="hidden" name="published" value={candidate.published ?? ''} />
    <input type="hidden" name="description" value={candidate.description ?? ''} />
    <input type="hidden" name="length" value={candidate.length?.toString() ?? ''} />
    <input type="hidden" name="isbn13" value={candidate.isbn13 ?? ''} />
    <input type="hidden" name="isbn10Upc" value={candidate.isbn10Upc ?? ''} />
    <input type="hidden" name="seriesName" value={candidate.series?.name ?? ''} />
    <input type="hidden" name="seriesNumber" value={candidate.series?.number != null ? formatSeriesNumber(candidate.series.number) : ''} />
    {/* Discogs' image is shown above, from Discogs, and goes no further: a record's cover is the Cover Art Archive's,
        looked up on save (§16 #67) */}
    <input type="hidden" name="coverUrl" value={candidate.provider === 'discogs' ? '' : (candidate.coverUrl ?? '')} />
    {/* the form it comes in, when the provider said (§16 #75): Open Library's physical format */}
    <input type="hidden" name="formats" value={(candidate.formats ?? []).join(',')} />
    {/* its language, when the provider said (§16 #76); blank takes the household's */}
    <input type="hidden" name="language" value={candidate.language ?? ''} />
    <input type="hidden" name="details" value={JSON.stringify(candidate.details)} />
    {/* a Discogs result's release is fetched once on save, for its tracklist and full pressing (§16 #55) */}
    {candidate.provider === 'discogs' ? <input type="hidden" name="source" value="discogs" /> : null}
  </>
);

/** Which shelf a result starts on: the one holding most of its type (shelfForType()), a record's either kind. */
export type ShelfForType = Partial<Record<MediaType, number>>;
const startingShelf = (type: MediaType, shelfFor: ShelfForType | undefined): number | undefined =>
  shelfFor?.[type] ?? (type === 'vinyl' ? shelfFor?.music : type === 'music' ? shelfFor?.vinyl : undefined);

const ShelfSelect: FC<{ libraries: Library[]; selected?: number }> = ({ libraries, selected }) => (
  <select name="libraryId" aria-label={useI18n().t('item.shelf')}>
    {libraries.map((l) => (
      <option value={String(l.id)} selected={l.id === selected}>
        {l.name}
      </option>
    ))}
  </select>
);

const CandidateCover: FC<{ candidate: Candidate }> = ({ candidate }) => (
  <div class="candidate-cover">
    {candidate.coverUrl ? (
      <img src={candidate.coverUrl} alt="" loading="lazy" data-fallback={candidate.mediaType} />
    ) : (
      <CoverFallback type={candidate.mediaType} title={candidate.title} />
    )}
  </div>
);

/** A metadata source as people know it — "Open Library", not the provider's id; a merged result names both. */
const PROVIDER_NAMES: Record<string, string> = {
  openlibrary: 'Open Library',
  googlebooks: 'Google Books',
  bgg: 'BoardGameGeek',
  discogs: 'Discogs',
};
const providerName = (id: string): string =>
  id
    .split('+')
    .map((p) => PROVIDER_NAMES[p] ?? p)
    .join(' + ');

const CandidateSummary: FC<{ candidate: Candidate }> = ({ candidate }) => {
  const i18n = useI18n();
  return (
  <>
    <strong>{candidate.title}</strong>
    {candidate.creators ? <div>{candidate.creators}</div> : null}
    <small class="muted">
      {mediaLabel(i18n, candidate.mediaType)}
      {candidate.published ? ` · ${candidate.published}` : ''}
      {candidate.publisher ? ` · ${candidate.publisher}` : ''}
      {' · '}
      {i18n.t('candidate.via', { provider: providerName(candidate.provider) })}
    </small>
    {/* §16 #63: Discogs' data carries its credit, linked to the release it came from */}
    {candidate.provider === 'discogs' ? (
      <small class="candidate-credit">
        <DiscogsCredit href={discogsUrl(releaseIdOf(candidate.details))} />
      </small>
    ) : null}
    {/* §16 #134: a result Google Books answered for links to its page there */}
    {googleResultLink(candidate) ? (
      <small class="candidate-credit">
        <a href={googleResultLink(candidate)!} class="google-link" rel="noreferrer">
          {i18n.t('credit.google_page')}
        </a>
      </small>
    ) : null}
    {candidate.series ? (
      <small class="muted candidate-series">
        {candidate.series.name}
        {candidate.series.number !== null ? <span class="mono"> #{formatSeriesNumber(candidate.series.number)}</span> : null}
      </small>
    ) : null}
  </>
  );
};

/** A lookup result with a one-click "add to shelf" form. */
/** A result the catalog already has (catalogMatches): a pill that opens it, so a second copy is a choice, not a slip. */
const InCatalogPill: FC<{ id: number | null | undefined }> = ({ id }) =>
  id ? (
    <a href={`/items/${id}`} class="pill in-catalog">
      {useI18n().t('candidate.in_catalog')}
    </a>
  ) : null;

/**
 * §16 #53: a scan's or search result's way onto your want list, as "Not owned" — or, when the catalog already has it,
 * that item. On the search results and on the review list of scans held offline alike.
 */
const WantButton: FC<{ mediaType: MediaType }> = ({ mediaType }) => {
  const i18n = useI18n();
  return (
    <button type="submit" name="want" value="1" class="btn" title={i18n.t('candidate.want_title')}>
      {wantLabel(mediaType, i18n)}
    </button>
  );
};

/**
 * "Do your connections have it?" (ARCH.md §16 #129), on something the household doesn't own: nothing is asked, and no
 * title leaves, until it is pressed. Shown only while a household is connected — the caller's to know.
 */
export const AskConnections: FC<{ title: string; mediaType: MediaType }> = ({ title, mediaType }) => (
  <div class="ask-connections">
    <button
      type="button"
      class="btn"
      hx-get={`/households/find?${new URLSearchParams({ type: mediaType, title })}`}
      hx-target="next .ask-answer"
      hx-swap="innerHTML"
      hx-disabled-elt="this"
    >
      {useI18n().t('candidate.ask')}
    </button>
    <small class="muted asking">{useI18n().t('candidate.asking')}</small>
    <div class="ask-answer" aria-live="polite"></div>
  </div>
);

export const CandidateCard: FC<{ candidate: Candidate; libraries: Library[]; inCatalog?: number | null; shelfFor?: ShelfForType; connected?: boolean }> = ({
  candidate,
  libraries,
  inCatalog,
  shelfFor,
  connected,
}) => {
  const { t } = useI18n();
  return (
  <article class="candidate">
    <CandidateCover candidate={candidate} />
    <div class="candidate-body">
      <CandidateSummary candidate={candidate} />
      <InCatalogPill id={inCatalog} />
      <form method="post" action="/items" class="candidate-save">
        <CandidateFields candidate={candidate} />
        <ShelfSelect libraries={libraries} selected={startingShelf(candidate.mediaType, shelfFor)} />
        <button type="submit">{t('candidate.add')}</button>
        <button type="submit" name="logOnly" value="1" class="btn" title={t('candidate.log_title')}>
          {t('candidate.log')}
        </button>
        <WantButton mediaType={candidate.mediaType} />
      </form>
      {connected && !inCatalog ? <AskConnections title={candidate.title} mediaType={candidate.mediaType} /> : null}
    </div>
  </article>
  );
};

/** When the device says a held scan was made: an ISO timestamp in UTC, or it isn't shown. */
export const SCANNED_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;

/**
 * One scan held on the device while offline, looked up now that it's back (ARCH.md §16 #48). The Add page's review
 * list shows one per held barcode, and nothing is added until someone presses Add here or "Add all". The form carries
 * `scanOwner`, the stamp of whoever it was rendered for, so POST /items refuses it once someone else is signed in.
 * The scan time shows in UTC until scan-review.js rewrites it in the device's own time.
 */
export const ReviewEntry: FC<{
  barcode: string;
  scannedAt: string | null;
  candidate: Candidate | null;
  notices: string[];
  libraries: Library[];
  scanOwner: string;
  inCatalog?: number | null;
  shelfFor?: ShelfForType;
}> = ({ barcode, scannedAt, candidate, notices, libraries, scanOwner, inCatalog, shelfFor }) => {
  const { t } = useI18n();
  const drop = (
    <button type="button" class="btn" data-review-drop>
      {t('candidate.drop')}
    </button>
  );
  return (
    <article class="candidate review-entry" data-barcode={barcode}>
      {candidate ? (
        <CandidateCover candidate={candidate} />
      ) : (
        <div class="candidate-cover">
          <div class="cover-fallback" aria-hidden="true">
            ?
          </div>
        </div>
      )}
      <div class="candidate-body">
        <small class="review-scan">
          {barcode}
          {scannedAt ? (
            <>
              {' · '}
              <Fill text={t('candidate.scanned')} with={{ time: <time datetime={scannedAt}>{`${ledgerDateTime(scannedAt)} UTC`}</time> }} />
            </>
          ) : null}
        </small>
        {candidate ? (
          <>
            <CandidateSummary candidate={candidate} />
            <InCatalogPill id={inCatalog} />
            {libraries.length ? (
              <form method="post" action="/items" class="candidate-save" data-review-add>
                <CandidateFields candidate={candidate} />
                <input type="hidden" name="scanOwner" value={scanOwner} />
                <ShelfSelect libraries={libraries} selected={startingShelf(candidate.mediaType, shelfFor)} />
                <button type="submit">{t('candidate.add')}</button>
                <WantButton mediaType={candidate.mediaType} />
                {drop}
              </form>
            ) : (
              <>
                <p class="notice">
                  <Fill text={t('candidate.no_shelf')} with={{ overview: <a href="/">{t('nav.overview')}</a> }} />
                </p>
                <div class="candidate-save">{drop}</div>
              </>
            )}
          </>
        ) : (
          <>
            <strong>{t('candidate.no_match')}</strong>
            {notices.map((n) => (
              <div class="muted">{n}</div>
            ))}
            <div class="candidate-save">
              <button type="button" class="btn" data-review-retry>
                {t('candidate.retry')}
              </button>
              {drop}
            </div>
          </>
        )}
      </div>
    </article>
  );
};

/**
 * What POST /items answers the review list with: the entry, now added — or, for Want, on the adder's want list: a new
 * item added as Not owned, or the one the catalog already had (§16 #53).
 */
export const ReviewAdded: FC<{ id: number; title: string; shelf: string; want?: 'new' | 'existing' }> = ({ id, title, shelf, want }) => (
  <article class="notice review-entry" data-added>
    <Fill
      text={useI18n().t(want === 'new' ? 'candidate.wanted_new' : want ? 'candidate.wanted_existing' : 'candidate.added')}
      with={{ title: <a href={`/items/${id}`}>{title}</a>, shelf }}
    />
  </article>
);

export const Pagination: FC<{ page: number; pages: number; makeHref: (page: number) => string }> = ({
  page,
  pages,
  makeHref,
}) =>
  pages > 1 ? (
    <nav class="pagination">
      {page > 1 ? <a href={makeHref(page - 1)}>{useI18n().t('page.prev')}</a> : <span />}
      <span class="muted">
        {page} / {pages}
      </span>
      {page < pages ? <a href={makeHref(page + 1)}>{useI18n().t('page.next')}</a> : <span />}
    </nav>
  ) : null;

/** Human labels for well-known details keys (per-media conventions, ARCH.md §5); any other key is shown by its name. */
const DETAIL_LABELS: Record<string, StringKey> = {
  reviewed_in: 'detail.reviewed_in',
  bgg_id: 'detail.bgg_id',
  players_min: 'detail.players_min',
  players_max: 'detail.players_max',
  playtime_min: 'detail.playtime_min',
  playtime_max: 'detail.playtime_max',
  weight: 'detail.weight', // BGG's complexity rating (§16 #60)
  discogs_id: 'detail.discogs_id',
  google_books_id: 'detail.google_books_id',
  format: 'filter.format',
  label: 'detail.label',
  catno: 'detail.catno',
  country: 'detail.country',
  year: 'column.year',
  genres: 'detail.genres',
  subtitle: 'detail.subtitle',
  series: 'item.series',
};

const isUrl = (v: unknown): v is string => typeof v === 'string' && /^https?:\/\//.test(v);

/**
 * Details values render as text, except URLs (e.g. reviewed_in), which link out — but only for this
 * household's own details. Another household's are text: a link on a page inside this app carries this
 * app's trust, and a connection could plant any URL it liked.
 */
const DetailValue: FC<{ value: unknown; links: boolean }> = ({ value, links }) => (
  <>
    {(Array.isArray(value) ? value : [value]).map((p, i) => (
      <>
        {i > 0 ? ', ' : ''}
        {links && isUrl(p) ? (
          <a href={p} rel="noopener noreferrer">
            {p.replace(/^https?:\/\//, '')}
          </a>
        ) : (
          String(p)
        )}
      </>
    ))}
  </>
);

export const DetailsList: FC<{ details: Record<string, unknown>; fromConnection?: boolean }> = ({ details, fromConnection }) => {
  const { t } = useI18n();
  const entries = Object.entries(details).filter(([, v]) => v !== null && v !== undefined && v !== '');
  if (!entries.length) return null;
  return (
    <dl class="details-list">
      {entries.map(([k, v]) => (
        <>
          <dt>{Object.hasOwn(DETAIL_LABELS, k) ? t(DETAIL_LABELS[k]!) : k.replaceAll('_', ' ')}</dt>
          <dd>
            <DetailValue value={v} links={!fromConnection} />
          </dd>
        </>
      ))}
    </dl>
  );
};

// ---------- a record's condition and pressing (ARCH.md §16 #55) ----------

/**
 * The edit form's grades: media and sleeve, each on Discogs' scale, blank for not graded. Only a record's form has
 * them; the route validates what comes back against the same fixed lists.
 */
export const GradeFields: FC<{ media: string | null; sleeve: string | null }> = ({ media, sleeve }) => {
  const { t } = useI18n();
  return (
  <>
    <div class="grid">
      <label>
        {t('item.media_grade')}
        <select name="mediaCondition">
          <option value="" selected={!media}>
            {t('itemform.not_graded')}
          </option>
          {MEDIA_GRADES.map((g) => (
            <option value={g} selected={media === g}>
              {GRADE_NAME[g]}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t('item.sleeve_grade')}
        <select name="sleeveCondition">
          <option value="" selected={!sleeve}>
            {t('itemform.not_graded')}
          </option>
          {SLEEVE_GRADES.map((g) => (
            <option value={g} selected={sleeve === g}>
              {GRADE_NAME[g]}
            </option>
          ))}
        </select>
      </label>
    </div>
    <p class="muted form-note">{t('itemform.grades_note')}</p>
  </>
  );
};

export type PriceFieldProps = {
  household: string | null;
  admin: boolean;
  item?: Item | null;
  // what a refused form sent, so nothing typed is lost, and why it was refused — tied to the field
  sent?: { amount: string; currency: string };
  error?: string | null;
};

/**
 * What was paid (§16 #61): an amount in a currency the form shows beside it and in its label. The currency is the
 * household's — or, for a price entered before the household changed currency, the one it was entered in, offered
 * beside the household's. With no household currency and no price there is no field, only where to set one: the
 * form never guesses a currency.
 */
export const PriceField: FC<PriceFieldProps> = ({ household, admin, item, sent, error }) => {
  const { t } = useI18n();
  const own = isStoredPrice(item?.purchasePrice, item?.purchaseCurrency) ? item!.purchaseCurrency : null;
  const choices = [...new Set([own, household].filter((c): c is string => !!c))];
  if (!choices.length) {
    return (
      <p class="muted form-note">
        {admin ? <Fill text={t('price.unset_admin')} with={{ link: <a href="/settings/users#currency">{t('price.unset_link')}</a> }} /> : t('price.unset_member')}
      </p>
    );
  }
  const currency = sent && choices.includes(sent.currency) ? sent.currency : (own ?? household)!;
  const value = sent ? sent.amount : own ? minorToDecimal(item!.purchasePrice!, own) : '';
  const described = [choices.length > 1 ? 'purchase-price-note' : null, error ? 'purchase-price-error' : null].filter(Boolean).join(' ');
  return (
    <div class="money-field">
      <label for="purchase-price">
        {t('price.label')}{' '}
        <small>{choices.length > 1 ? t('price.hint') : t('price.hint_in', { currency })}</small>
      </label>
      <div class="money-input">
        {choices.length > 1 ? (
          <select name="purchaseCurrency" aria-label={t('price.currency_label')}>
            {choices.map((c) => (
              <option value={c} selected={c === currency}>
                {c}
              </option>
            ))}
          </select>
        ) : (
          <>
            <span class="money-code" aria-hidden="true">
              {currency}
            </span>
            <input type="hidden" name="purchaseCurrency" value={currency} />
          </>
        )}
        <input
          id="purchase-price"
          name="purchasePrice"
          value={value}
          inputmode="decimal"
          autocomplete="off"
          placeholder={currencyDigits(currency) ? '0.00' : '0'}
          aria-invalid={error ? 'true' : undefined}
          aria-describedby={described || undefined}
        />
      </div>
      {choices.length > 1 ? (
        <p class="muted form-note" id="purchase-price-note">
          {t('price.kept_note', { own: own!, household: household! })}
        </p>
      ) : null}
      {error ? (
        <p class="field-error" id="purchase-price-error">
          {error}
        </p>
      ) : null}
    </div>
  );
};

/** What was paid for an item, on its page (§16 #61). */
export const Money: FC<{ minor: number | string; currency: string }> = ({ minor, currency }) => (
  <span class="money">{formatMoney(minor, currency)}</span>
);

/** The words for how many a shelf holds, by its one type when it holds only one: "of 12 records", "of 3 items". */
function shelfHolds(byType: Array<{ mediaType: MediaType; count: number }>): PluralKey {
  const types = [...new Set(byType.filter((t) => t.count > 0).map((t) => (t.mediaType === 'music' ? 'vinyl' : t.mediaType)))];
  const only = types.length === 1 ? types[0]! : 'other';
  return only === 'vinyl' ? 'paidtotals.of_record' : only === 'other' ? 'paidtotals.of_item' : `paidtotals.of_${only}`;
}

/**
 * A shelf's totals (§16 #61): "Paid ₹30,200 for 9 · US$45 for 2, in USD — of 12 records on this shelf". One sum per
 * currency, never added across currencies, the household's first. Nothing at all while nothing on it has a price.
 */
export const PaidTotals: FC<{ totals: { items: number; byType: Array<{ mediaType: MediaType; count: number }>; paid: CurrencyTotal[] }; household: string | null }> = ({
  totals,
  household,
}) => {
  const { t, n } = useI18n();
  if (!totals.paid.length) return null;
  const ordered = [...totals.paid].sort((a, b) =>
    a.currency === household ? -1 : b.currency === household ? 1 : a.currency.localeCompare(b.currency),
  );
  return (
    <p class="paid-totals">
      <span class="eyebrow">{t('item.paid')}</span>{' '}
      {ordered.map((sum, i) => (
        <>
          {i ? <span class="muted"> · </span> : null}
          <span class="money">{formatMoney(sum.total, sum.currency)}</span>{' '}
          <span class="muted">
            {/* counts are data: monospace, grouped as the amounts are */}
            <Fill
              text={t(household && sum.currency !== household ? 'paidtotals.for_in' : 'paidtotals.for')}
              with={{ count: <span class="mono">{formatCount(sum.count)}</span>, currency: sum.currency }}
            />
          </span>
        </>
      ))}{' '}
      <span class="muted">
        <Fill
          text={n(shelfHolds(totals.byType), totals.items, { count: '{count}' })}
          with={{ count: <span class="mono">{formatCount(totals.items)}</span> }}
        />
      </span>
    </p>
  );
};

/** One grade on the item page: its code in a mono pill, Discogs' wording beside it. */
export const Grade: FC<{ grade: string }> = ({ grade }) => {
  const name = GRADE_NAME[grade as keyof typeof GRADE_NAME] ?? grade;
  // "Very Good Plus (VG+)" → "Very Good Plus": the pill already says VG+
  const words = name.replace(/\s*\([^)]*\)$/, '');
  return (
    <>
      <span class="pill grade">{grade}</span>
      {words !== grade ? <span class="muted">{words}</span> : null}
    </>
  );
};

/** A record's tracklist, folded: a long one shouldn't push the rest of the page off a phone. */
export const Tracklist: FC<{ tracks: Track[] }> = ({ tracks }) => {
  const { t, n } = useI18n();
  if (!tracks.length) return null;
  return (
    <details class="tracklist">
      <summary>
        {t('pressing.tracklist')} <span class="mono muted">· {n('pressing.tracks', trackCount(tracks))}</span>
      </summary>
      <ol class="tracks">
        {tracks.map((track) =>
          'heading' in track ? (
            <li class="track-heading">{track.heading}</li>
          ) : (
            <li>
              <span class="track-pos mono">{track.position ?? ''}</span>
              <span class="track-title">
                {track.title}
                {track.artist ? <span class="track-artist muted"> — {track.artist}</span> : null}
              </span>
              <span class="track-time mono">{track.duration ?? ''}</span>
            </li>
          ),
        )}
      </ol>
    </details>
  );
};

/** How a record's details divide: the pressing and tracklist, the rest, and whether Discogs is owed a credit. */
function pressingParts(details: Record<string, unknown>) {
  const { pressing, tracklist, rest } = splitPressing(details);
  const empty = !pressing.length && !tracklist.length;
  const discogs = discogsLink({ mediaType: 'vinyl', details }); // only ever called for a record
  return { pressing, tracklist, rest, empty, discogs };
}

/** The pressing section's own content, above its Refresh button: the pressing, the tracklist, Discogs' credit. */
const PressingBody: FC<{ details: Record<string, unknown> }> = ({ details }) => {
  const { pressing, tracklist, empty, discogs } = pressingParts(details);
  return (
    <>
      {pressing.length ? <DetailsList details={Object.fromEntries(pressing)} /> : null}
      {empty ? <p class="muted">{useI18n().t('pressing.none')}</p> : null}
      <Tracklist tracks={tracklist} />
      {discogs && !empty ? <DiscogsAttribution href={discogs} /> : null}
    </>
  );
};

/** What follows the pressing section: the rest of the details, and Discogs' credit when they're all it credits. */
const PressingMore: FC<{ details: Record<string, unknown> }> = ({ details }) => {
  const { rest, empty, discogs } = pressingParts(details);
  return (
    <>
      {Object.keys(rest).length ? (
        <div class="detail-section">
          <p class="eyebrow">{useI18n().t('item.details')}</p>
          <DetailsList details={rest} />
        </div>
      ) : null}
      {discogs && empty ? <DiscogsAttribution href={discogs} /> : null}
    </>
  );
};

/**
 * A record's pressing — label, catalogue number, country, year, format — and its tracklist, then whatever else its
 * details hold, as the plain list every item page has. Used by the item page and the share page alike: pressing
 * details are public catalogue data (§9). `after` sits between the pressing and the rest (the Refresh button).
 * Discogs' credit (§16 #63) goes right below the pressing it credits — or, for a record whose only Discogs data is
 * in the plain list (its genres), below that — when `discogsLink()` says the record owes one. `inPlace` (the item
 * page's) wraps what "Refresh from Discogs" can change in the ids `PressingSwap` answers with.
 */
export const RecordDetails: FC<{ details: Record<string, unknown>; after?: unknown; publicPage?: boolean; inPlace?: boolean }> = ({
  details,
  after,
  publicPage,
  inPlace,
}) => {
  const { empty } = pressingParts(details);
  return (
    <>
      {empty && publicPage ? null : (
        <div class="detail-section" id="pressing">
          <p class="eyebrow">{useI18n().t('pressing.title')}</p>
          {inPlace ? (
            <div id="pressing-body">
              <PressingBody details={details} />
            </div>
          ) : (
            <PressingBody details={details} />
          )}
          {after}
        </div>
      )}
      {inPlace ? (
        <div id="pressing-more">
          <PressingMore details={details} />
        </div>
      ) : (
        <PressingMore details={details} />
      )}
    </>
  );
};

/**
 * What "Refresh from Discogs" answers htmx with (§16 #55): the pressing section's content, which its form swaps, and
 * what follows the section, out of band. The section's Refresh button and live region stay where they are.
 */
export const PressingSwap: FC<{ details: Record<string, unknown> }> = ({ details }) => (
  <>
    <div id="pressing-body">
      <PressingBody details={details} />
    </div>
    <div id="pressing-more" hx-swap-oob="true">
      <PressingMore details={details} />
    </div>
  </>
);
// ---------- want lists and purchase links (ARCH.md §16 #53) ----------

/** What the toggle says: a book is read; a record or a game is only wanted. */
export const wantLabel = (mediaType: MediaType, { t }: Translator = ENGLISH) => t(mediaType === 'book' ? 'wantbar.read' : 'wantbar.want');

/**
 * Purchase links as a list of outbound links. Every URL here was checked as http(s) on the way in and again on the
 * way out of a share page; each opens a new tab with `noopener noreferrer`, so the page it opens can't reach back into
 * this one and is never told where it came from — a share page's token stays out of every shop's logs.
 */
export const BuyLinks: FC<{ links: Array<{ label: string; url: string }> }> = ({ links }) =>
  links.length ? (
    <ul class="buy-links">
      {links.map((l) => (
        <li>
          <a href={l.url} target="_blank" rel="noopener noreferrer" class="buy-link">
            <span>{l.label}</span>
            <small class="mono">{linkHost(l.url)} ↗</small>
          </a>
        </li>
      ))}
    </ul>
  ) : null;

/**
 * The item page's want-list bar: the signed-in member's own toggle, and who else in the household wants it. htmx swaps
 * the bar in place; without it the form posts and lands back on the item page.
 */
/**
 * Whether "Want to read" has nothing to offer: a book the household owns and has read or is reading — someone finished
 * it (a re-read too) or has it open now. Its status is the household's summary of everyone's reads (§16 #41).
 */
export const wantIsMoot = (item: Pick<Item, 'mediaType' | 'copies' | 'status' | 'rereading'>): boolean =>
  item.mediaType === 'book' && item.copies > 0 && (item.status === 'completed' || item.status === 'in_progress' || !!item.rereading);

export const WantBar: FC<{
  item: Pick<Item, 'id' | 'mediaType' | 'copies' | 'status' | 'rereading'>;
  wanters: Array<{ id: number; username: string }>;
  viewer: { id: number };
}> = ({ item, wanters, viewer }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const mine = wanters.some((w) => w.id === viewer.id);
  const others = wanters.filter((w) => w.id !== viewer.id);
  // an owned book someone's read or reading: no button to want it — unless it's already on a list, which stays
  // removable (and says whose); the empty bar keeps its id, so a swap after a removal has a place to land
  if (wantIsMoot(item) && !wanters.length) return <div class="want-bar" id="want-bar" hidden></div>;
  return (
    <div class="want-bar" id="want-bar">
      <form method="post" action={`/items/${item.id}/want`} hx-post={`/items/${item.id}/want`} hx-target="#want-bar" hx-swap="outerHTML" class="inline">
        <input type="hidden" name="want" value={mine ? '0' : '1'} />
        <button type="submit" class={mine ? 'btn want-toggle on' : 'btn want-toggle'} aria-pressed={mine ? 'true' : 'false'}>
          <span aria-hidden="true">{mine ? '✓' : '+'}</span> {wantLabel(item.mediaType, i18n)}
        </button>
      </form>
      {mine ? (
        <a href="/wants" class="muted want-note">
          {t('wantbar.mine')}
        </a>
      ) : null}
      {others.length ? (
        <small class="muted want-note">
          {t(mine ? 'wantbar.also' : 'wantbar.others', { names: others.map((w) => w.username).join(', ') })}
        </small>
      ) : null}
    </div>
  );
};

/** "Where to buy" is for something to get: an item nobody owns, or one someone wants. Links stay either way. */
export const buyIsShown = (item: Pick<Item, 'copies'>, wanters: unknown[]): boolean => item.copies === 0 || wanters.length > 0;

/**
 * The item page's purchase links, with a form to add one and a Remove on each — the household's, so any member may.
 * htmx swaps the section in place; `error` says why a link was refused.
 */
export const BuySection: FC<{
  itemId: number;
  links: Array<{ id: number; label: string; url: string }>;
  error?: string;
  label?: string;
  url?: string;
}> = ({ itemId, links, error, label, url }) => {
  const { t } = useI18n();
  return (
  <div class="detail-section buy-section" id="buy">
    <p class="eyebrow">{t('share.where_to_buy')}</p>
    {error ? <p class="error" role="alert">{error}</p> : null}
    {links.length ? (
      <ul class="buy-links editable">
        {links.map((l) => (
          <li>
            <a href={l.url} target="_blank" rel="noopener noreferrer" class="buy-link">
              <span>{l.label}</span>
              <small class="mono">{linkHost(l.url)} ↗</small>
            </a>
            <form
              method="post"
              action={`/items/${itemId}/links/${l.id}/delete`}
              hx-post={`/items/${itemId}/links/${l.id}/delete`}
              hx-target="#buy"
              hx-swap="outerHTML"
              class="inline"
            >
              <button type="submit" class="progress-delete" aria-label={t('buylinks.remove', { label: l.label })}>
                {t('shelf.remove')}
              </button>
            </form>
          </li>
        ))}
      </ul>
    ) : (
      <p class="muted form-note">{t('buylinks.none')}</p>
    )}
    <details class="read-add" open={!!error}>
      <summary>{t('buylinks.add_one')}</summary>
      <form method="post" action={`/items/${itemId}/links`} hx-post={`/items/${itemId}/links`} hx-target="#buy" hx-swap="outerHTML" class="inline-form buy-form">
        <input name="label" placeholder={t('buylinks.label_placeholder')} maxlength={60} value={label ?? ''} aria-label={t('buylinks.label')} />
        <input name="url" type="url" placeholder="https://…" required inputmode="url" value={url ?? ''} aria-label={t('buylinks.address')} />
        <button type="submit">{t('buylinks.add')}</button>
      </form>
    </details>
  </div>
  );
};

// ---------- formats and editions (ARCH.md §16 #75) ----------

/** A format in the page's language, by its code; a code this version doesn't know is shown as stored. */
export function formatName({ t }: Translator, code: string): string {
  const key = `format.${code}`;
  return isStringKey(key) ? t(key) : formatLabel(code);
}

/** An item's formats as pills: "Hardcover · Ebook". Nothing for an item held in none. */
export const FormatPills: FC<{ formats: string[] }> = ({ formats }) =>
  formats.length ? (
    <span class="format-pills">
      {formats.map((code) => (
        <span class="pill format">{formatName(useI18n(), code)}</span>
      ))}
    </span>
  ) : null;

/**
 * The form's "Held as" checkboxes: one group per kind, each named by its code (`format-hardcover`), so a plain form
 * post carries the set without repeated names. Every kind's group is rendered; app.js shows the one the Type select
 * says, and without script all show, each saying which kind it is for.
 */
export const FormatsFields: FC<{ mediaType: MediaType; formats: string[] }> = ({ mediaType, formats }) => {
  const i18n = useI18n();
  return (
  <div class="formats-fields" data-formats-for={mediaType}>
    {(Object.keys(FORMATS) as MediaType[])
      .filter((t) => FORMATS[t].length)
      .map((t) => (
        <fieldset class="formats-group" data-formats-kind={t} hidden={t !== mediaType}>
          <legend>
            {i18n.t('itemform.held_as')} <small class="muted">({mediaLabel(i18n, t).toLowerCase()})</small>
          </legend>
          {FORMATS[t].map((f) => (
            <label class="inline-check">
              <input type="checkbox" name={`format-${f.code}`} value="1" checked={t === mediaType && formats.includes(f.code)} /> {formatName(i18n, f.code)}
            </label>
          ))}
        </fieldset>
      ))}
  </div>
  );
};

/**
 * "Also held as": the other editions' identifiers, one line each — format, ISBN or barcode, publisher, year — the
 * item's lines and two blank ones, each field named by its line (`edition-0-isbn`). Their point is the scan: a
 * barcode of another edition finds this item. Private like the main ISBN.
 */
export const EditionsFields: FC<{ mediaType: MediaType; editions: EditionDraft[] }> = ({ mediaType, editions }) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const lines = [...editions, { format: null, isbn: null, publisher: null, year: null }, { format: null, isbn: null, publisher: null, year: null }].slice(
    0,
    MAX_EDITIONS_PER_ITEM,
  );
  const options = FORMATS[mediaType].length ? FORMATS[mediaType] : ALL_FORMATS;
  return (
    <details class="editions-fields" open={editions.length > 0}>
      <summary>
        {t('item.also_held_as')} <small class="muted">{editions.length ? n('itemform.editions_count', editions.length) : t('itemform.editions_none')}</small>
      </summary>
      <p class="muted form-note">
        {t('itemform.editions_note')}
      </p>
      <div class="editions-rows">
        {lines.map((e, i) => (
          <div class="edition-row">
            <label>
              <span class="muted">{t('filter.format')}</span>
              <select name={`edition-${i}-format`} aria-label={t('itemform.edition_format_label', { n: i + 1 })}>
                <option value="" selected={!e.format}>
                  —
                </option>
                {options.map((f) => (
                  <option value={f.code} selected={e.format === f.code}>
                    {formatName(i18n, f.code)}
                  </option>
                ))}
              </select>
            </label>
            <label>
              <span class="muted">{t('itemform.edition_isbn')}</span>
              <input name={`edition-${i}-isbn`} value={e.isbn ?? ''} inputmode="numeric" class="mono" aria-label={t('itemform.edition_isbn_label', { n: i + 1 })} />
            </label>
            <label>
              <span class="muted">{t('item.publisher')}</span>
              <input name={`edition-${i}-publisher`} value={e.publisher ?? ''} aria-label={t('itemform.edition_publisher_label', { n: i + 1 })} />
            </label>
            <label>
              <span class="muted">{t('column.year')}</span>
              <input name={`edition-${i}-year`} value={e.year ?? ''} class="mono" size={6} aria-label={t('itemform.edition_year_label', { n: i + 1 })} />
            </label>
          </div>
        ))}
      </div>
    </details>
  );
};
// ---------- language (ARCH.md §16 #76) ----------

/** An item's language as a pill — only when it differs from the household's, so a shelf of one language stays plain. */
export const LanguagePill: FC<{ language: string | null; household: string }> = ({ language, household }) =>
  language && language !== household ? <span class="pill language">{languageName(language)}</span> : null;
