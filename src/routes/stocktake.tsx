// Stocktake (ARCH.md §16 #112): walk along a shelf scanning every barcode, then see what is there, what is missing,
// what belongs elsewhere and what the catalog has never heard of. The browser holds the walk (public/stocktake.js: a
// barcode and a time each, on the device, the signed-in account's — as held scans are); the server keeps nothing. The
// report is a POST of the codes as JSON, answered from the items as they are in one D1 batch. In the app only: nothing
// here reaches a share page, a feed or a connection, and the service worker stores none of it.
import { Hono, type Context } from 'hono';
import type { FC } from 'hono/jsx';
import {
  BULK_MAX,
  isbn10OfEan,
  listLibraries,
  stocktake,
  STOCKTAKE_CODES,
  STOCKTAKE_SCANS,
  STOCKTAKE_SEEN,
  stocktakeLocations,
  type StocktakeItem,
  type StocktakeMatch,
  type StocktakeMissing,
  type StocktakeProbe,
  type StocktakeReport,
} from '../db/queries';
import type { AppEnv } from '../env';
import { scanQueueOwner } from '../lib/auth';
import { formatCount } from '../lib/money';
import { classifyBarcode, isbn13Of } from '../metadata';
import { BulkNotice } from '../views/bulk';
import { MEDIA_ICON, NotOwnedPill } from '../views/components';
import { Fill, useI18n } from '../views/i18n';
import { cspAllowWasm } from '../lib/csp';
import { page, partial } from '../views/layout';

const stocktakeRoutes = new Hono<AppEnv>();

/** A barcode as a scanner reads it, or an old ISBN-10 as someone types it (hyphens and spaces aside). */
const CODE = /^(?:\d{8,14}|\d{9}[\dX])$/;
const tidy = (raw: string) => raw.replace(/[\s-]/g, '').toUpperCase();

/**
 * A scanned code with every form the catalog may hold it under, the way catalogKeys() pairs them for a lookup (§16 #94):
 * a 978 EAN-13 and the ISBN-10 it stands for, an ISBN-10 and its EAN-13, and a UPC-A with and without the leading zero
 * that makes it an EAN-13 — so a book scanned by its barcode meets a row that holds either number. Null for what isn't
 * a barcode.
 */
export function stocktakeProbe(raw: string): StocktakeProbe | null {
  const code = tidy(raw);
  const classified = CODE.test(code) ? classifyBarcode(code) : null;
  if (!classified) return null;
  const keys = new Set([classified.code]);
  if (classified.kind === 'isbn13') {
    const ten = isbn10OfEan(classified.code);
    if (ten) keys.add(ten);
  } else if (classified.kind === 'isbn10') {
    keys.add(isbn13Of(classified.code));
  } else {
    if (classified.code.length === 12) keys.add(`0${classified.code}`);
    if (classified.code.length === 13 && classified.code.startsWith('0')) keys.add(classified.code.slice(1));
  }
  return { code, keys: [...keys] };
}

/** The code the Add page's queue would hold for one nothing was found for: digits only, so an ISBN-10 goes as its EAN-13. */
const holdable = (code: string) => (/^\d{8,14}$/.test(code) ? code : isbn13Of(code));

const shelfId = (c: Context<AppEnv>): number | null => {
  const raw = c.req.param('id') ?? '';
  return /^\d{1,15}$/.test(raw) ? Number(raw) : null;
};

const pagePath = (id: number, location: string | null) => `/libraries/${id}/stocktake${location ? `?location=${encodeURIComponent(location)}` : ''}`;

// ---------- the page ----------

stocktakeRoutes.get('/libraries/:id/stocktake', async (c) => {
  const id = shelfId(c);
  if (id === null) return c.notFound();
  const [libs, locations] = await Promise.all([listLibraries(c.env.DB), stocktakeLocations(c.env.DB, id)]);
  const lib = libs.find((l) => l.id === id);
  if (!lib) return c.notFound();
  const asked = c.req.query('location') ?? '';
  // a location is one in use on this shelf, as stored; anything else is the whole shelf
  const location = locations.some((l) => l.location === asked) ? asked : null;
  if (asked && location === null) return c.redirect(pagePath(id, null));
  const { t } = c.get('i18n');
  const here = pagePath(id, location);
  cspAllowWasm(c); // the scanner compiles ZXing's WebAssembly on this page (§16 #118)
  return page(
    c,
    t('stocktake.title'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('stocktake.title')}</h1>
          <span class="sub">
            <a href={`/libraries/${id}`}>{lib.name}</a>
            {location ? ` · ${location}` : ''}
          </span>
        </div>
      </div>
      <p class="muted">{t('stocktake.intro')}</p>

      {/* what a "Move here" did (the bulk move's own notice, §16 #47); stocktake.js then shows the report again */}
      <BulkNotice query={c.req.query()} libraries={libs} />

      {locations.length ? (
        <form method="get" action={`/libraries/${id}/stocktake`} class="inline-form stocktake-scope">
          <label>
            {t('stocktake.location')}{' '}
            <select name="location">
              <option value="" selected={location === null}>
                {t('stocktake.whole_shelf', { count: formatCount(lib.itemCount) })}
              </option>
              {locations.map((l) => (
                <option value={l.location} selected={l.location === location}>
                  {l.location} ({formatCount(l.count)})
                </option>
              ))}
            </select>
          </label>
          <button type="submit" class="btn">
            {t('stocktake.choose')}
          </button>
        </form>
      ) : null}

      {/* The walk. stocktake.js holds its states in one variable, mirrored here as data-stocktake (§16 #105):
          loading → ready ⇄ reporting, or other (this device holds another shelf's walk), or unavailable. Its fixed
          sentences ride as data-*: the script fills in the numbers and never builds a sentence of its own. */}
      <section
        id="stocktake"
        class="stocktake"
        data-stocktake="loading"
        data-scope={`${id}|${location ?? ''}`}
        data-path={here}
        data-base={`/libraries/${id}/stocktake`}
        data-location={location ?? ''}
        data-part={String(STOCKTAKE_CODES)}
        data-max={String(STOCKTAKE_SCANS)}
        data-move-max={String(BULK_MAX)}
        data-auto={c.req.query('bulk') ? '1' : undefined}
        data-msg-here={t('stocktake.msg_here')}
        data-msg-elsewhere={t('stocktake.msg_elsewhere')}
        data-msg-unknown={t('stocktake.msg_unknown')}
        data-msg-held={t('stocktake.msg_held')}
        data-msg-already={t('stocktake.msg_already')}
        data-msg-invalid={t('stocktake.msg_invalid')}
        data-msg-full={t('stocktake.msg_full')}
        data-msg-unavailable={t('stocktake.msg_unavailable')}
        data-msg-other={t('stocktake.msg_another')}
        data-msg-busy={t('stocktake.msg_busy')}
        data-msg-removed={t('stocktake.msg_removed')}
        data-msg-cleared={t('stocktake.msg_cleared')}
        data-msg-working={t('stocktake.msg_working')}
        data-msg-progress={t('stocktake.msg_progress')}
        data-msg-done={t('stocktake.msg_done')}
        data-msg-failed={t('stocktake.msg_failed')}
        data-msg-offline={t('stocktake.msg_offline')}
        data-msg-signed-out={t('stocktake.msg_signed_out')}
        data-msg-handed={t('stocktake.msg_handed')}
        data-msg-handed-some={t('stocktake.msg_handed_some')}
        data-msg-hint={t('stocktake.msg_hint')}
        data-msg-not-catalogued={t('stocktake.not_catalogued_short')}
        data-msg-elsewhere-short={t('stocktake.elsewhere_short')}
        data-label-remove={t('stocktake.remove')}
        data-label-remove-code={t('stocktake.remove_code')}
      >
        {/* stays in sight while the list grows: the field a handheld scanner types into, the count, and what the last
            scan was — said in words (aria-live), beside the camera's beep and buzz */}
        <div class="stocktake-bar">
          <form id="stocktake-entry" class="inline-form">
            <label>
              {t('add.barcode')}
              <input id="stocktake-code" name="code" inputmode="numeric" autocomplete="off" enterkeyhint="done" placeholder={t('add.barcode_placeholder')} />
            </label>
            <button type="submit">{t('stocktake.add')}</button>
            <span class="stocktake-count">
              <strong id="stocktake-count" class="mono">
                0
              </strong>{' '}
              {t('stocktake.scanned')}
            </span>
          </form>
          <p id="stocktake-live" class="stocktake-live" aria-live="polite"></p>
        </div>

        {/* another shelf's walk is on this device: go back to it, or start over here */}
        <article id="stocktake-other" class="notice" hidden>
          <p>
            <span id="stocktake-other-text"></span> <a id="stocktake-other-link" href={`/libraries/${id}`}>{t('stocktake.other_back')}</a>
          </p>
          <button type="button" class="btn" id="stocktake-other-clear" data-confirm={t('stocktake.clear_confirm')}>
            {t('stocktake.other_clear')}
          </button>
        </article>

        <video id="scanner-video" playsinline muted></video>
        <div class="inline-form stocktake-actions">
          <button type="button" id="scanner-start" class="btn">
            {t('add.start_camera')}
          </button>
          <button type="button" id="scanner-stop" class="btn" hidden>
            {t('add.stop')}
          </button>
          <button type="button" id="stocktake-report-button">
            {t('stocktake.show_report')}
          </button>
          <button type="button" id="stocktake-clear" class="btn btn-quiet" data-confirm={t('stocktake.clear_confirm')}>
            {t('stocktake.clear')}
          </button>
        </div>
        <p id="scanner-status" class="muted" aria-live="polite"></p>

        <div id="stocktake-report" class="stocktake-report" aria-busy="false"></div>

        <h2 class="eyebrow" id="stocktake-list-title">
          {t('stocktake.list_title')}
        </h2>
        <p id="stocktake-empty" class="muted">
          {t('stocktake.list_empty')}
        </p>
        <ul id="stocktake-list" class="stocktake-rows" aria-labelledby="stocktake-list-title"></ul>
      </section>
      <noscript>
        <p class="notice">{t('stocktake.noscript')}</p>
      </noscript>
      <script src="/scan-queue.js" defer></script>
      <script src="/stocktake.js" defer></script>
      <script src="/scanner.js" defer></script>
    </>,
    libs, // the sidebar's list too (§16 #68)
  );
});

// ---------- one scan, named ----------

/**
 * What one barcode is, for the line that says "Scanned 12: The Dispossessed": its title, and whether the catalog has
 * it here, elsewhere or not at all. A read, so a GET; one batch. Nothing is recorded — the browser already holds the
 * scan, and holds it whether or not this answers.
 */
stocktakeRoutes.get('/libraries/:id/stocktake/check', async (c) => {
  const id = shelfId(c);
  const probe = stocktakeProbe(c.req.query('code') ?? '');
  if (id === null || !probe) return c.json({ error: 'Not a barcode.' }, 400);
  const report = await stocktake(c.env.DB, { libraryId: id, location: c.req.query('location') || null }, [probe]);
  if (!report.library) return c.json({ error: 'No such shelf.' }, 404);
  const hit = report.here[0] ?? report.elsewhere[0];
  return c.json({ where: report.here.length ? 'here' : hit ? 'elsewhere' : 'unknown', title: hit?.title ?? null });
});

// ---------- the report ----------

const Creators: FC<{ item: StocktakeItem }> = ({ item }) => (item.creators ? <small class="muted"> · {item.creators}</small> : null);

const ItemLine: FC<{ item: StocktakeItem }> = ({ item }) => (
  <>
    <span aria-hidden="true">{MEDIA_ICON[item.mediaType]}</span> <a href={`/items/${item.id}`}>{item.title}</a>
    <Creators item={item} />
    {item.copies === 0 ? (
      <>
        {' '}
        <NotOwnedPill />
      </>
    ) : null}
  </>
);

/** A list cut at its limit says so, with the whole count. */
const Cut: FC<{ shown: number; total: number }> = ({ shown, total }) => {
  const { t } = useI18n();
  return total > shown ? <p class="notice">{t('stocktake.cut', { shown: formatCount(shown), total: formatCount(total) })}</p> : null;
};

/** One group of the report. `data-group` and `data-count` are what stocktake.js joins a later part's rows by. */
const Group: FC<{ name: string; title: string; hint: string; count: number; empty: string; children?: unknown }> = ({ name, title, hint, count, empty, children }) => (
  <section class="stocktake-group" data-group={name}>
    <h3>
      {title}{' '}
      <span class="mono stocktake-n" data-count>
        {formatCount(count)}
      </span>
    </h3>
    <p class="muted">{hint}</p>
    <p class="muted" data-empty hidden={count > 0}>
      {empty}
    </p>
    {children}
  </section>
);

const MOVE_ALL = 'stocktake-move-all';

/** The existing bulk move (POST /bulk, §16 #47), aimed here: its authorisation, its batch, its notice. */
const MoveFields: FC<{ libraryId: number; location: string | null }> = ({ libraryId, location }) => (
  <>
    <input type="hidden" name="action" value="move" />
    <input type="hidden" name="libraryId" value={String(libraryId)} />
    {location ? <input type="hidden" name="location" value={location} /> : null}
    <input type="hidden" name="back" value={pagePath(libraryId, location)} />
  </>
);

const Report: FC<{ report: StocktakeReport; libraryId: number; location: string | null }> = ({ report, libraryId, location }) => {
  const { t } = useI18n();
  const { here, elsewhere, unknown, rest } = report;
  const where = (m: StocktakeMatch) =>
    m.libraryId === libraryId ? (m.location ? t('stocktake.at_location', { location: m.location }) : t('stocktake.no_location')) : m.location ? `${m.shelf} · ${m.location}` : m.shelf;
  return (
    // data-seen: the items this part found here, which the browser names to the last part so they aren't called missing
    <div class="stocktake-part" data-seen={here.map((m) => m.id).join(',')}>
      <h2 id="stocktake-report-title" tabindex={-1} data-focus-landing>
        {t('stocktake.report_title')}
      </h2>
      <Group name="here" title={t('stocktake.here')} hint={t('stocktake.here_hint')} count={here.length} empty={t('stocktake.here_empty')}>
        <ul class="stocktake-rows">
          {here.map((m) => (
            <li data-item={String(m.id)}>
              <span class="stocktake-what">
                <ItemLine item={m} />
              </span>
              <span class="mono stocktake-code">{m.code}</span>
            </li>
          ))}
        </ul>
      </Group>

      {rest ? (
        <Group name="missing" title={t('stocktake.missing')} hint={t('stocktake.missing_hint')} count={rest.missingTotal} empty={t('stocktake.missing_empty')}>
          <Cut shown={rest.missing.length} total={rest.missingTotal} />
          <ul class="stocktake-rows">
            {rest.missing.map((m: StocktakeMissing) => (
              <li data-item={String(m.id)}>
                <span class="stocktake-what">
                  <ItemLine item={m} />
                  {/* in the app, so the borrower's name shows as the item's own page shows it */}
                  {m.lentTo ? (
                    <>
                      {' '}
                      <span class="pill lent">{t('stocktake.lent_to', { borrower: m.lentTo })}</span>
                    </>
                  ) : null}
                </span>
                {m.location && !location ? <span class="mono stocktake-code">{m.location}</span> : null}
              </li>
            ))}
          </ul>
        </Group>
      ) : null}

      <Group name="elsewhere" title={t('stocktake.elsewhere')} hint={t('stocktake.elsewhere_hint')} count={elsewhere.length} empty={t('stocktake.elsewhere_empty')}>
        {/* every row's id also joins this form (its form attribute), so the rows of a later part come with theirs */}
        <form id={MOVE_ALL} method="post" action="/bulk" class="inline-form" data-move-all hidden={elsewhere.length < 2 || elsewhere.length > BULK_MAX}>
          <MoveFields libraryId={libraryId} location={location} />
          <button type="submit" class="btn">
            {t('stocktake.move_all')}
          </button>
        </form>
        <ul class="stocktake-rows">
          {elsewhere.map((m) => (
            <li data-item={String(m.id)}>
              <span class="stocktake-what">
                <ItemLine item={m} />
                <small class="muted"> — {where(m)}</small>
              </span>
              <input type="hidden" name="id" value={String(m.id)} form={MOVE_ALL} />
              <form method="post" action="/bulk" class="inline-form">
                <MoveFields libraryId={libraryId} location={location} />
                <input type="hidden" name="id" value={String(m.id)} />
                <button type="submit" class="btn" aria-label={t('stocktake.move_here_item', { title: m.title })}>
                  {t('stocktake.move_here')}
                </button>
              </form>
            </li>
          ))}
        </ul>
      </Group>

      <Group name="unknown" title={t('stocktake.unknown')} hint={t('stocktake.unknown_hint')} count={unknown.length} empty={t('stocktake.unknown_empty')}>
        {/* nothing is added from here: the codes go to the Add page's own queue (§16 #94), where "Add all" looks them up */}
        <p class="inline-form" data-handoff-row hidden={unknown.length === 0}>
          <button type="button" class="btn" data-stocktake-handoff>
            {t('stocktake.handoff')}
          </button>
          <span>
            <Fill text={t('stocktake.handoff_then')} with={{ add: <a href="/add">{t('nav.add')}</a> }} />
          </span>
        </p>
        <ul class="stocktake-rows">
          {unknown.map((code) => (
            <li data-code={code} data-hold={holdable(code)}>
              <span class="mono stocktake-what">{code}</span>
              <a href={`/add?barcode=${encodeURIComponent(holdable(code))}`} aria-label={t('stocktake.add_by_hand_code', { code })}>
                {t('stocktake.add_by_hand')}
              </a>
            </li>
          ))}
        </ul>
      </Group>

      {rest ? (
        <Group
          name="unscannable"
          title={t('stocktake.unscannable')}
          hint={t('stocktake.unscannable_hint')}
          count={rest.unscannableTotal}
          empty={t('stocktake.unscannable_empty')}
        >
          <Cut shown={rest.unscannable.length} total={rest.unscannableTotal} />
          <ul class="stocktake-rows">
            {rest.unscannable.map((m) => (
              <li data-item={String(m.id)}>
                <input type="checkbox" class="stocktake-tick" aria-label={t('stocktake.seen_item', { title: m.title })} />
                <span class="stocktake-what">
                  <ItemLine item={m} />
                </span>
                {m.location && !location ? <span class="mono stocktake-code">{m.location}</span> : null}
              </li>
            ))}
          </ul>
        </Group>
      ) : null}
    </div>
  );
};

type ReportBody = { codes?: unknown; location?: unknown; scanOwner?: unknown; seen?: unknown; last?: unknown };

/**
 * The report for one part of a walk: at most STOCKTAKE_CODES barcodes, each as the browser held it. Every part says
 * which of its codes are here, elsewhere or unknown; the last (`last`) also says what the shelf holds that nothing
 * named — its own codes or `seen`, the items earlier parts found here. An HTML partial, for stocktake.js alone;
 * refusals are a plain sentence. Refused for scans held for another account (`scanOwner`), as "Add all" refuses them.
 * It writes nothing: a POST for its body, Origin-checked like every POST.
 */
stocktakeRoutes.post('/libraries/:id/stocktake/report', async (c) => {
  const id = shelfId(c);
  if (id === null) return c.text('No such shelf.', 404);
  let body: ReportBody;
  try {
    body = await c.req.json<ReportBody>();
  } catch {
    return c.text('Invalid JSON body.', 400);
  }
  if (body === null || typeof body !== 'object') return c.text('Invalid JSON body.', 400);
  if (body.scanOwner !== (await scanQueueOwner(c.env.SESSION_SECRET ?? '', c.get('user')))) {
    return c.text('Those scans were held for whoever was signed in before. Reload the page.', 409);
  }
  const sent = Array.isArray(body.codes) ? body.codes : null;
  if (!sent) return c.text('codes required.', 400);
  if (sent.length > STOCKTAKE_CODES) return c.text(`Send at most ${STOCKTAKE_CODES} barcodes per request.`, 400);
  const probes: StocktakeProbe[] = [];
  const had = new Set<string>();
  for (const entry of sent) {
    const raw = typeof entry === 'string' ? entry : entry !== null && typeof entry === 'object' ? (entry as { code?: unknown }).code : undefined;
    const probe = typeof raw === 'string' && raw.length <= 40 ? stocktakeProbe(raw) : null;
    if (!probe) return c.text('Not a barcode.', 400);
    if (had.has(probe.code)) continue;
    had.add(probe.code);
    probes.push(probe);
  }
  const seenRaw = body.seen === undefined ? [] : Array.isArray(body.seen) ? body.seen : null;
  // STOCKTAKE_SEEN is everything the earlier parts of a full walk can have named, so the browser's list always fits
  // (stocktake.js names each item once; the query below does too, for a list that doesn't)
  if (!seenRaw || seenRaw.length > STOCKTAKE_SEEN || seenRaw.some((v) => !Number.isSafeInteger(v) || (v as number) < 1)) {
    return c.text(`seen takes at most ${STOCKTAKE_SEEN} item ids.`, 400);
  }
  // text, and well-formed text: JSON can spell half a surrogate pair, which the report's links (encodeURIComponent) refuse
  if (body.location !== undefined && body.location !== null && (typeof body.location !== 'string' || /\p{Surrogate}/u.test(body.location))) {
    return c.text('location must be text.', 400);
  }
  const location = body.location || null;
  const report = await stocktake(c.env.DB, { libraryId: id, location }, probes, { rest: body.last === true, seen: seenRaw as number[] });
  if (!report.library) return c.text('No such shelf.', 404);
  return partial(c, <Report report={report} libraryId={id} location={location} />);
});

export default stocktakeRoutes;
