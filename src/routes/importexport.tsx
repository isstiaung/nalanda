import { Hono } from 'hono';
import { writerOf } from './items';
import { cleanKindleBook, kindleBookTooLong, MAX_KINDLE_BOOKS_PER_REQUEST, MAX_KINDLE_HIGHLIGHTS_PER_REQUEST } from '../lib/quotes';
import type { MediaType, NewItem } from '../db/schema';
import { MEDIA_TYPES } from '../db/schema';
import {
  countBackfillable,
  getLibrary,
  getSiteSettings,
  importItems,
  listCustomFields,
  listLibraries,
  listPeople,
  loansForIdRange,
  mergeCalibreItems,
  mergeImportItems,
  nextBackfillable,
  pageItems,
  exportCellsForIdRange,
  updateItem,
  importKindle,
  withUnknownColumns,
} from '../db/queries';
import type { AppEnv } from '../env';
import { storeCover } from '../lib/covers';
import {
  acceptCalibreRow,
  attributePeople,
  calibreRatingOutOfTen,
  csvLine,
  EXPORT_COLUMNS,
  itemToCsvLine,
  looksLikeCalibre,
  looksLikeGoodreads,
  looksLikeNalandaExport,
  mapGoodreadsRow,
  mapLibibRow,
  mapNalandaRow,
  type ImportOptions,
  type PeopleTally,
  type RowLeftOut,
  looksLikeLibraryThing,
  looksLikeStoryGraph,
  mapLibraryThingRow,
  mapStoryGraphRow,
} from '../lib/csv';
import { findCover, findDescription } from '../metadata';
import { parseDetails } from '../lib/share';
import { parseCustom } from '../lib/custom';
import { mediaLabel } from '../views/i18n';
import { page, todayOf } from '../views/layout';
import { importRowProblem, tooLongReason } from '../lib/limits';
import { MAX_SERIES_NAME } from '../lib/series';

const importexport = new Hono<AppEnv>();

/** A JSON body that is an object: `null`, a number or an array parses as JSON too, and has none of a body's fields. */
export const isJsonObject = (body: unknown): body is Record<string, unknown> => body !== null && typeof body === 'object' && !Array.isArray(body);

importexport.get('/import', async (c) => {
  const [libs, backfill] = await Promise.all([listLibraries(c.env.DB), countBackfillable(c.env.DB)]);
  const items = (n: number) => (n === 1 ? 'item' : 'items');
  const i18n = c.get('i18n');
  const { t } = i18n; // the headings and buttons (§16 #93); the explanations stay English for now
  return page(
    c,
    t('import.title'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('import.title')}</h1>
          <span class="sub">{t('import.sub')}</span>
        </div>
        <div class="page-actions">
          <a href="/export.csv" class="btn" data-export>
            {t('import.export')}
          </a>
        </div>
      </div>
      <div id="export-status" class="prewrap muted mono" aria-live="polite"></div>
      <p class="muted">
        Export your libib collection or Goodreads, StoryGraph or LibraryThing library as CSV — or a
        Nalanda export, to restore or move a catalog, or a Calibre catalogue of your e-books (CSV, or{' '}
        <span class="mono">calibredb</span>’s JSON) — and drop it here; the format is auto-detected. The file is parsed in your browser and uploaded in small batches; a column we
        don't recognize becomes a private custom field of that name — shown on the item's page, never on a share page
        unless an admin switches that field on under Members (the preview names them). Reading-site rows that match a
        book already on your shelves (by ISBN, then title + author) merge their rating, review,
        shelves, and read date onto it — the file wins. The rest are added as “Not owned”
        reading-log entries, dated when the file says they were added; tick the box below to date
        the matched books that way too. Reads, ratings and reviews a file brings are yours, the
        signed-in member's; a Nalanda export keeps each one with the member of the same name here,
        and brings back every loan, open and returned. A Calibre book that matches one already here only adds to it —
        that it is held as an e-book, an ISBN or series it lacked, the file’s tags — and changes nothing you have typed;
        the rest are added as e-books, owned unless you choose otherwise below. No file path is kept.
      </p>
      <form id="import-form" class="panel form-card">
        <label>
          {t('import.csv_file')}
          <input type="file" id="import-file" accept=".csv,.json,text/csv,application/json" required />
        </label>
        <div class="grid">
          <label>
            {t('import.into_shelf')}
            <select id="import-library">
              {libs.map((l) => (
                <option value={String(l.id)}>{l.name}</option>
              ))}
            </select>
          </label>
          <label>
            {t('import.default_type')} <small class="muted">{t('import.default_type_hint')}</small>
            <select id="import-default-type">
              {MEDIA_TYPES.map((type) => (
                <option value={type} selected={type === 'book'}>
                  {mediaLabel(i18n, type)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          <input type="checkbox" id="import-music-as-vinyl" checked />
          {t('import.music_as_vinyl')}
        </label>
        <label>
          <input type="checkbox" id="import-dates" />
          {t('import.dates')}{' '}
          <small class="muted">(Goodreads’ and StoryGraph’s Date Added, LibraryThing’s Entry Date; a book the file adds always takes it)</small>
        </label>
        <fieldset class="import-choice">
          <legend>
            {t('import.calibre')} <small class="muted">{t('import.calibre_hint')}</small>
          </legend>
          <label class="inline-check">
            <input type="radio" name="calibre-owned" id="import-calibre-owned" value="1" checked />
            {t('import.calibre_owned')}
          </label>
          <label class="inline-check">
            <input type="radio" name="calibre-owned" id="import-calibre-not-owned" value="0" />
            {t('import.calibre_not_owned')}
          </label>
        </fieldset>
        <div class="inline-form">
          <button type="button" id="import-preview" class="btn">
            {t('import.preview')}
          </button>
          <button type="button" id="import-run" class="btn-primary">
            {t('import.run')}
          </button>
        </div>
      </form>
      <div id="import-status" class="prewrap muted mono" aria-live="polite"></div>

      <section class="section-break" id="kindle">
        <p class="eyebrow">{t('import.kindle')}</p>
        <p class="muted">
          Drop <span class="mono">My Clippings.txt</span> from a Kindle, or the notebook a Kindle app emails you (HTML). Each
          highlight becomes a quote of yours on the book it is from — matched by title and author, or added as a “Not
          owned” reading-log entry when it isn’t here — dated when Kindle recorded it, private until you share it. A note
          Kindle attached to a highlight becomes the quote’s note. Importing the same file again adds nothing twice. For a
          book already here, the preview also suggests your reading from the clippings that carry a page — the furthest
          page you reached, and a read started on your first clipping’s day if you had none — ticked for you to keep or
          untick; a Location is not a page, and nothing is ever marked finished.
        </p>
        <form id="kindle-form" class="panel form-card">
          <label>
            {t('import.kindle_file')}
            <input type="file" id="kindle-file" accept=".txt,.html,.htm,text/plain,text/html" required />
          </label>
          <label>
            {t('import.kindle_shelf')}
            <select id="kindle-library">
              {libs.map((l) => (
                <option value={String(l.id)}>{l.name}</option>
              ))}
            </select>
          </label>
          {/* the preview fills it (public/import.js): a ticked suggestion per matched book, §16 #125 */}
          <fieldset id="kindle-progress" class="kindle-progress" hidden>
            <legend>{t('import.kindle_progress')}</legend>
            <p class="muted">{t('import.kindle_progress_hint')}</p>
            <div id="kindle-progress-list"></div>
          </fieldset>
          <div class="inline-form">
            <button type="button" id="kindle-preview" class="btn">
              {t('import.preview')}
            </button>
            <button type="button" id="kindle-run" class="btn-primary">
              {t('import.kindle_run')}
            </button>
          </div>
        </form>
        <div id="kindle-status" class="prewrap muted mono" aria-live="polite"></div>
      </section>

      <section class="section-break">
        <p class="eyebrow">{t('import.backfill')}</p>
        {backfill.total > 0 ? (
          <>
            <p>
              <span class="mono">{backfill.noCover}</span> {items(backfill.noCover)} missing cover art ·{' '}
              <span class="mono">{backfill.noDescription}</span> {items(backfill.noDescription)} missing a description
            </p>
            <p class="muted">
              Backfill matches by ISBN/UPC first (Open Library, Google Books, iTunes), then by title and
              author — a different edition's cover may be used, but never a different book's: covers are
              stored only when the source's title or identifiers agree with the item. A record's cover
              comes only from the Cover Art Archive, by barcode or by artist and title, and its details
              from Discogs. The matching record also
              fills an empty description, publisher, year or page count — never what you've written
              yourself. Re-run any time.
            </p>
            <button type="button" id="backfill-run">
              {t('import.run_backfill')}
            </button>
            <div id="backfill-status" class="prewrap muted mono" aria-live="polite"></div>
          </>
        ) : (
          <p class="muted">{t('import.backfill_done')}</p>
        )}
      </section>
      <script src="/import.js" defer></script>
    </>,
    libs, // the sidebar's list too (§16 #68)
  );
});

type ImportBody = {
  libraryId?: number;
  dryRun?: boolean;
  defaultType?: string;
  musicAsVinyl?: boolean;
  dates?: boolean; // the box: a matched book's date added from the file too (§16 #90)
  // a Calibre catalogue (§16 #124): whether its e-books are owned copies (the page's choice; owned unless it says
  // otherwise), and the largest rating in the whole file, which says whether its ratings are out of ten or of five
  calibreOwned?: boolean;
  ratingMax?: number;
  rows?: Array<Record<string, string>>;
};

const MAX_ROWS_PER_REQUEST = 250;

importexport.post('/api/import', async (c) => {
  let body: ImportBody;
  try {
    body = await c.req.json<ImportBody>();
  } catch {
    return c.json({ error: 'Invalid JSON body.' }, 400);
  }
  if (!isJsonObject(body)) return c.json({ error: 'Invalid JSON body.' }, 400);
  // anything but a plain object of text cells — what a parsed CSV row is — is skipped and counted, never handed to a
  // mapper that would trim a number and answer 500
  const sent = Array.isArray(body.rows) ? body.rows : [];
  const rows = sent.filter((r) => isJsonObject(r) && Object.values(r).every((cell) => typeof cell === 'string'));
  if (sent.length > MAX_ROWS_PER_REQUEST) {
    return c.json({ error: `Send at most ${MAX_ROWS_PER_REQUEST} rows per request.` }, 400);
  }
  const libraryId = Number(body.libraryId);
  if (!Number.isInteger(libraryId)) return c.json({ error: 'libraryId required.' }, 400);
  // the household's currency (§16 #61): what a price the file gives no currency for was paid in
  const [lib, settings] = await Promise.all([getLibrary(c.env.DB, libraryId), getSiteSettings(c.env.DB)]);
  if (!lib) return c.json({ error: 'No such shelf.' }, 400);

  const opts: ImportOptions = {
    defaultType: (MEDIA_TYPES as readonly string[]).includes(body.defaultType ?? '')
      ? (body.defaultType as MediaType)
      : 'book',
    musicAsVinyl: body.musicAsVinyl !== false,
    currency: settings.currency,
  };

  const headers = rows.length > 0 ? Object.keys(rows[0]!) : [];
  // our own export first: its columns are specific enough that it can't be mistaken for either of the others
  const format = looksLikeNalandaExport(headers)
    ? 'nalanda'
    : looksLikeGoodreads(headers)
      ? 'goodreads'
      : looksLikeStoryGraph(headers)
        ? 'storygraph'
        : looksLikeLibraryThing(headers)
          ? 'librarything'
          : looksLikeCalibre(headers)
            ? 'calibre'
            : 'libib';
  // the reading-site exports match and merge onto the books already here (§16 #14, #87); libib's and our own only add
  const isGoodreads = format === 'goodreads' || format === 'storygraph' || format === 'librarything';
  const dates = body.dates === true;

  // the household's custom fields (§16 #95), which a Nalanda export's `custom` cell is matched to by name — read up
  // front only for one; any other file's are read below, and only when it has a column nobody recognises (§16 #119)
  let customFields = format === 'nalanda' ? await listCustomFields(c.env.DB) : [];
  const mapped = [];
  let skipped = sent.length - rows.length;
  // a Calibre row is accepted or left out with its reason (acceptCalibreRow, §16 #124), which the page then says
  const left: Partial<Record<RowLeftOut, number>> = {};
  const calibre = {
    owned: body.calibreOwned !== false,
    // the whole file's largest rating when the page sent it; from a caller that didn't, this batch's
    ratingOutOfTen: calibreRatingOutOfTen(
      typeof body.ratingMax === 'number' && Number.isFinite(body.ratingMax)
        ? body.ratingMax
        : format === 'calibre'
          ? rows.reduce((max, row) => {
              const key = Object.keys(row).find((k) => k.trim().toLowerCase() === 'rating');
              const n = key ? Number.parseFloat(row[key]!) : NaN;
              return Number.isFinite(n) && n > max ? n : max;
            }, 0)
          : null,
    ),
  };
  // rows left out for a value longer than its field takes (§16 #123), by what was too long: each is skipped whole and
  // counted — never cut to fit — and the preview and the result name the field and its limit
  const tooLong = new Map<string, number>();
  for (const row of rows) {
    if (format === 'calibre') {
      const accepted = acceptCalibreRow(row, calibre);
      if ('row' in accepted) mapped.push(accepted.row);
      else if ('tooLong' in accepted) {
        // a value longer than its field takes: counted with every other importer's, by what was too long (§16 #123)
        const reason = tooLongReason(accepted.tooLong);
        tooLong.set(reason, (tooLong.get(reason) ?? 0) + 1);
        skipped++;
      } else {
        left[accepted.left] = (left[accepted.left] ?? 0) + 1;
        skipped++;
      }
      continue;
    }
    const m =
      format === 'nalanda'
        ? mapNalandaRow(row, settings.currency, settings.language, customFields)
        : format === 'goodreads'
          ? mapGoodreadsRow(row)
          : format === 'storygraph'
            ? mapStoryGraphRow(row)
            : format === 'librarything'
              ? mapLibraryThingRow(row)
              : mapLibibRow(row, opts);
    const long = m ? importRowProblem(m, MAX_SERIES_NAME) : null;
    if (long) {
      const reason = tooLongReason(long);
      tooLong.set(reason, (tooLong.get(reason) ?? 0) + 1);
      skipped++;
    } else if (m) mapped.push(m);
    else skipped++;
  }
  const leftOut = [...tooLong].map(([reason, rows]) => ({ reason, rows }));

  // Whose each read and review becomes (§16 #43): a Nalanda export names its members, and in an admin's import a name
  // that is a member here keeps them; everything else — another name, a file that names nobody, or any import by a
  // member, who changes only their own reading — is the importer's.
  const user = c.get('user');
  const keepNames = user.role === 'admin';
  // Unrecognised columns become private custom fields (§16 #119), never details. The fields are the household's, so
  // only an admin's import makes one (as only an admin adds one under Members); a member's fills the ones already here.
  const mayCreate = user.role === 'admin';
  if (format !== 'nalanda' && mapped.some((m) => m.unknown?.length)) customFields = await listCustomFields(c.env.DB);
  const people = await listPeople(c.env.DB);
  const members = new Map(people.map((p) => [p.username, p.id]));
  const tally: PeopleTally = new Map();
  const withOwners = mapped.map((m) => {
    // quotes too (§16 #77): left as the file names them, every one would be the importer's (quoteInsertStatements);
    // and who added it, from a Nalanda export's added_by, by the same rule — the importer when the file names nobody
    const { reads, reviews, plays, wants, quotes, addedBy } = attributePeople(m, members, user.id, tally, keepNames);
    return { ...m, reads, reviews, plays, wants, quotes, item: { ...m.item, libraryId, addedBy } };
  });

  if (body.dryRun) {
    const byType: Record<string, number> = {};
    for (const m of mapped) byType[m.item.mediaType ?? 'book'] = (byType[m.item.mediaType ?? 'book'] ?? 0) + 1;
    const match = isGoodreads ? await mergeImportItems(c.env.DB, withOwners, true, undefined, dates, { fields: customFields, mayCreate }) : null;
    // a Calibre file matches too, and only ever adds to what it matches (§16 #124)
    const shelved = format === 'calibre' ? await mergeCalibreItems(c.env.DB, withOwners, true, undefined, { fields: customFields, mayCreate }) : null;
    // a merge says it for the rows it would add; every row of the other formats is added
    const unknown = match?.unknown ?? shelved?.unknown ?? withUnknownColumns(c.env.DB, withOwners, customFields, mayCreate).report;
    const nameOf = (id: number | null) => (id === null ? null : (people.find((p) => p.id === id)?.username ?? null));
    return c.json({
      format,
      mapped: mapped.length,
      skipped,
      tooLong: leftOut,
      byType,
      merged: match?.merged ?? shelved?.merged ?? 0,
      fresh: match?.inserted ?? shelved?.inserted ?? 0,
      // matched books whose notes have no room left for the file's (§16 #123): the rest of the row still merges
      notesFull: match?.notesFull ?? 0,
      // matched books with no room for all of the file's tags (an item holds MAX_TAGS_PER_ITEM): they take what fits
      tagsFull: match?.tagsFull ?? shelved?.tagsFull ?? 0,
      // a Calibre file (§16 #124): what its matched books would gain, how they are held, and how its ratings were read
      ...(shelved
        ? {
            calibre: {
              added: shelved.added,
              unchanged: shelved.unchanged,
              notOwnedKept: shelved.notOwnedKept,
              owned: calibre.owned,
              ratingOutOfTen: calibre.ratingOutOfTen,
              rated: mapped.filter((m) => m.item.rating != null).length,
            },
            left,
          }
        : {}),
      // a libib row carries no reads of its own: the tally counted what importItems will derive from its status and dates
      reads: match?.reads ?? [...tally.values()].reduce((n, t) => n + t.reads, 0),
      // matched books the file dates differently (§16 #90): what the box would set, or will
      dated: match?.dated ?? 0,
      // a Nalanda export's loans, and how many of them are still out (§16 #57)
      loans: mapped.reduce((n, m) => n + (m.loans?.length ?? 0), 0),
      loansOut: mapped.reduce((n, m) => n + (m.loans?.filter((l) => l.returnedOn === null).length ?? 0), 0),
      // purchase prices the rows bring (§16 #61), and the household's currency, which any without their own are in
      prices: mapped.filter((m) => m.item.purchasePrice !== null && m.item.purchasePrice !== undefined).length,
      currency: settings.currency,
      // libib prices that couldn't be read as one in the household's currency (or there is none): they stay in details
      pricesLeft: mapped.filter((m) => m.item.purchasePrice == null && 'price' in parseDetails(m.item.details)).length,
      // a Nalanda export's custom fields' values (§16 #95): how many land on a field of the same name here, how many
      // had no field here, and how many didn't fit their field's kind — the last two are dropped, never kept in details
      customValues: mapped.reduce((n, m) => n + Object.keys(parseCustom(m.item.custom)).length, 0),
      customDropped: mapped.reduce((n, m) => n + (m.customDropped ?? 0), 0),
      customUnfit: mapped.reduce((n, m) => n + (m.customUnfit ?? 0), 0),
      // what the columns nobody recognises become (§16 #119): fields made or matched, by name, and every column left out
      unknown,
      // A household of one importing its own file has nobody to tell apart: the preview says nothing new then.
      ...(people.length > 1 || [...tally.keys()].some((name) => name !== undefined && name !== user.username)
        ? { importer: user.username, keepsNames: keepNames }
        : {}),
      // per name in the file: what it brings and whose it becomes here — `as` null is nobody's (a former member)
      people: [...tally.entries()].map(([name, t]) => ({
        name: name === undefined ? null : name,
        former: name === null,
        reads: t.reads,
        reviews: t.reviews,
        ...(t.wants ? { wants: t.wants } : {}), // only from a file that has want lists in it (§16 #53)
        as: nameOf(t.to),
        known: t.known,
      })),
      sample: mapped.slice(0, 5).map((m) => ({
        title: m.item.title,
        mediaType: m.item.mediaType,
        creators: m.item.creators,
        tags: m.tags,
      })),
    });
  }

  // `format` too: after a failed batch the page says what a re-run would do, which depends on it (public/import.js)
  if (isGoodreads) {
    const { inserted, merged, reads, dated, unknown, notesFull, tagsFull } = await mergeImportItems(c.env.DB, withOwners, false, writerOf(c), dates, { fields: customFields, mayCreate });
    return c.json({ inserted, merged, reads, skipped, tooLong: leftOut, notesFull: notesFull ?? 0, tagsFull: tagsFull ?? 0, dated: dates ? dated : 0, format, unknown });
  }
  if (format === 'calibre') {
    const done = await mergeCalibreItems(c.env.DB, withOwners, false, writerOf(c), { fields: customFields, mayCreate });
    return c.json({ inserted: done.inserted, merged: done.merged, skipped, tooLong: leftOut, tagsFull: done.tagsFull, format, unknown: done.unknown, left, calibre: { added: done.added, unchanged: done.unchanged, notOwnedKept: done.notOwnedKept } });
  }
  // the fields the batch's unrecognised columns need are made at the head of the items' own batch (§16 #39, #119)
  const planned = withUnknownColumns(c.env.DB, withOwners, customFields, mayCreate);
  const inserted = (await importItems(c.env.DB, planned.rows, [], planned.lead)).length;
  return c.json({ inserted, merged: 0, skipped, tooLong: leftOut, format, unknown: planned.report });
});

/**
 * The Kindle import (§16 #77): books with their highlights, parsed in the browser (public/kindle.js) and posted in
 * batches of at most MAX_KINDLE_BOOKS_PER_REQUEST books. Each becomes the signed-in member's quotes, on the matching
 * book or a new Not owned one on the shelf chosen. `dryRun` matches without writing.
 */
importexport.post('/api/import/kindle', async (c) => {
  let body: { libraryId?: unknown; dryRun?: unknown; books?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Invalid JSON body.' }, 400);
  }
  if (!isJsonObject(body)) return c.json({ error: 'Invalid JSON body.' }, 400);
  const sent = Array.isArray(body.books) ? body.books : [];
  if (sent.length > MAX_KINDLE_BOOKS_PER_REQUEST) return c.json({ error: `Send at most ${MAX_KINDLE_BOOKS_PER_REQUEST} books per request.` }, 400);
  // each book kept with where it was in the batch posted: one left out (too long, or nothing in it) shifts the rest,
  // and the page ties a suggestion to its book by that place (§16 #123, #125)
  const kept = sent.flatMap((raw: unknown, at: number) => {
    const book = cleanKindleBook(raw);
    return book ? [{ at, book }] : [];
  });
  const books = kept.map((k) => k.book);
  if (books.reduce((n, b) => n + b.highlights.length, 0) > MAX_KINDLE_HIGHLIGHTS_PER_REQUEST) {
    return c.json({ error: `Send at most ${MAX_KINDLE_HIGHLIGHTS_PER_REQUEST} highlights per request.` }, 400);
  }
  const libraryId = Number(body.libraryId);
  if (!Number.isInteger(libraryId)) return c.json({ error: 'libraryId required.' }, 400);
  if (!(await getLibrary(c.env.DB, libraryId))) return c.json({ error: 'No such shelf.' }, 400);
  const result = await importKindle(c.env.DB, books, { libraryId, userId: c.get('user').id, today: todayOf(c) }, body.dryRun === true);
  // books left out for a title or an author longer than an item's may be (§16 #123): counted among `skipped`, and by themselves
  return c.json({
    ...result,
    suggestions: result.suggestions.map((s) => ({ ...s, i: kept[s.i]!.at })),
    skipped: sent.length - books.length,
    tooLong: sent.filter(kindleBookTooLong).length,
  });
});

/**
 * Cover backfill, one small batch per request — the browser loops (like /api/import).
 * The batch stays small to respect the free plan's 50-subrequest budget: a full-chain
 * miss costs up to ~9 outbound fetches per item (see findCover).
 */
// Two, not three: each item can spend a dozen subrequests and parse several provider payloads,
// against a 10 ms CPU budget and 50 subrequests per request. Three was tripping the limit in production.
const BACKFILL_BATCH = 2;

importexport.post('/api/backfill-covers', async (c) => {
  const sent = await c.req.json<{ after?: number }>().catch(() => null);
  const body = isJsonObject(sent) ? sent : {}; // no body, or one that isn't an object, starts from the first item
  const after = Number.isInteger(body.after) && body.after! >= 0 ? body.after! : 0;

  const batch = await nextBackfillable(c.env.DB, after, BACKFILL_BATCH);
  let tried = 0;
  let found = 0;
  let byTitle = 0;
  let enriched = 0;
  let lastId = after;
  let stopped = false;
  for (const item of batch) {
    // sequential on purpose: polite to providers, predictable subrequest count
    try {
      const result = await findCover(
        c.env,
        {
          barcode: item.isbn13 ?? item.isbn10Upc,
          title: item.title,
          creators: item.creators,
          mediaType: item.mediaType,
          musicbrainzId: parseDetails(item.details)['musicbrainz_id'],
          wantCover: !item.coverKey,
        },
        // an item that only wants a description keeps the cover it has — nothing is fetched for it
        item.coverKey ? async () => null : (url) => storeCover(c.env.COVERS, url),
      );
      // Only ever fills blanks: what the household wrote always wins over a provider.
      const patch: Partial<NewItem> = {};
      if (!item.coverKey && result?.key) patch.coverKey = result.key;
      const match = result?.candidate;
      if (match) {
        if (!item.description?.trim() && match.description) patch.description = match.description;
        if (!item.publisher?.trim() && match.publisher) patch.publisher = match.publisher;
        if (!item.published?.trim() && match.published) patch.published = match.published;
        if (item.length === null && match.length) patch.length = match.length;
      }
      // Open Library keeps descriptions on the work record, so ask for it only when one is still missing
      if (!patch.description && !item.description?.trim()) {
        const fromWork = await findDescription(match ?? null);
        if (fromWork) patch.description = fromWork;
      }
      if (Object.keys(patch).length) await updateItem(c.env.DB, item.id, patch, writerOf(c));
      if (patch.coverKey) {
        found++;
        if (result?.method === 'title') byTitle++;
      }
      if (patch.description || patch.publisher || patch.published || patch.length) enriched++;
      tried++;
      lastId = item.id;
    } catch {
      // A hung provider or the subrequest budget must not end the whole run: report the progress
      // made, and let the browser carry on from the item after this one.
      stopped = true;
      lastId = item.id;
      break;
    }
  }

  return c.json({ tried, found, byTitle, enriched, lastId, done: !stopped && batch.length < BACKFILL_BATCH });
});

/**
 * Items per request when the Export button pages through the catalog (ARCH.md §16 #38). Reading, mapping and
 * writing a page of 250 measured about 2 ms of CPU warm and 6 ms on a cold isolate, with rows heavier than
 * production's; the whole 2,000-item catalog in one request measured 12 ms warm and 20 ms cold, past the free
 * plan's 10 ms.
 */
export const EXPORT_PAGE = 250;

/**
 * Loans a page carries at most, beside its items (§16 #57). Writing a loan costs about as much as the rest of an
 * item's row; 250 items with twenty loans each, their text all to be encoded, measured 5–6 ms warm and 8 ms cold
 * where the page alone took under 1. A page that would pass this ends at the last item whose loans all fit, and the
 * next page starts after it.
 */
export const EXPORT_LOANS = 1000;

/**
 * Items after `afterId` as CSV lines, with their tags, reads, reviews, loans, reading logs, plays, series, wants and
 * purchase links: two D1 calls, the items and one batch for everything beside them (§16 #53). With `loanLimit`, a page
 * ends before it would carry more loans than that, and an item with more of its own goes out alone, for a third call.
 * `more` says another page may follow. `people` names each item's adder (`added_by`), read once per request.
 */
async function exportRows(
  d1: D1Database,
  scope: number | undefined,
  afterId: number,
  limit: number,
  libNames: Map<number, string>,
  people: Map<number, string>,
  loanLimit?: number,
): Promise<{ csv: string; count: number; lastId: number; more: boolean }> {
  let items = await pageItems(d1, { libraryId: scope, afterId, limit });
  if (!items.length) return { csv: '', count: 0, lastId: afterId, more: false };
  let more = items.length === limit;
  const [from, to] = [items[0]!.id, items.at(-1)!.id];
  // one batch for every cell beside the items (§16 #37, #53), its loans held to the page's limit as before (§16 #57)
  const cells = await exportCellsForIdRange(d1, from, to, scope, loanLimit === undefined ? undefined : loanLimit + 1);
  let loanMap = cells.loans;
  if (cells.loanCutAt !== null) {
    // more loans than a page carries: the item they stopped at may be missing some, so the page ends before it
    const cutAt = cells.loanCutAt;
    const first = items[0]!;
    items = items.filter((item) => item.id < cutAt);
    if (!items.length) {
      // that item alone has more than a page's worth: it goes out alone, with every loan
      items = [first];
      loanMap = (await loansForIdRange(d1, first.id, first.id, scope)).loans;
    }
    more = true;
  }
  let csv = '';
  for (const item of items) {
    csv += itemToCsvLine(
      item,
      libNames.get(item.libraryId) ?? '',
      cells.tags.get(item.id) ?? [],
      cells.progress.get(item.id) ?? [],
      cells.reads.get(item.id) ?? [],
      cells.reviews.get(item.id) ?? [],
      loanMap.get(item.id) ?? [],
      cells.plays.get(item.id) ?? [],
      item.seriesId !== null ? (cells.series.get(item.seriesId) ?? null) : null,
      cells.wants.get(item.id) ?? [],
      cells.links.get(item.id) ?? [],
      cells.editions.get(item.id) ?? [],
      cells.quotes.get(item.id) ?? [],
      cells.borrows.get(item.id) ?? [],
      item.addedBy === null ? null : (people.get(item.addedBy) ?? null),
      cells.customFields, // the household's fields (§16 #95), read in the cells' batch: their names key the `custom` cell
    );
  }
  return { csv, count: items.length, lastId: items.at(-1)!.id, more };
}

importexport.get('/export.csv', async (c) => {
  const libraryId = Number.parseInt(c.req.query('library') ?? '', 10);
  const scope = Number.isInteger(libraryId) ? libraryId : undefined;
  const after = c.req.query('after');
  if (after !== undefined && !/^\d{1,15}$/.test(after)) return c.text('after must be an item id', 400);
  // the shelves' names and the members' (for added_by), once for every page of the export
  const [libs, members] = await Promise.all([listLibraries(c.env.DB), listPeople(c.env.DB)]);
  const libNames = new Map(libs.map((l) => [l.id, l.name]));
  const people = new Map(members.map((m) => [m.id, m.username]));
  const today = todayOf(c);
  const headers = {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="nalanda-export-${today}.csv"`,
    'cache-control': 'no-store',
  };

  if (after !== undefined) {
    // One page per request, as the Export button asks for it (public/import.js), which joins the pages into
    // one file. The header row leads the first page only; `x-export-next` names where the next page starts,
    // and is missing once a page comes back short — short of items, not ended early for its loans.
    const afterId = Number(after);
    const page = await exportRows(c.env.DB, scope, afterId, EXPORT_PAGE, libNames, people, EXPORT_LOANS);
    return new Response((afterId === 0 ? csvLine([...EXPORT_COLUMNS]) : '') + page.csv, {
      headers: {
        ...headers,
        'x-export-rows': String(page.count),
        ...(page.more ? { 'x-export-next': String(page.lastId) } : {}),
      },
    });
  }

  // Without a cursor, the whole export in one streamed response: what the link does without JavaScript, and
  // what a script fetching /export.csv gets. Its CPU grows with the catalog, so a large one can be cut off by
  // the free plan's 10 ms limit, and the download fails rather than completing. Two D1 calls a page (the items, then
  // one batch for tags, reads, reviews, loans, reading progress, plays, series, wants and purchase links) against the
  // 50 budgeted per invocation. One page per pull, so a slow
  // download holds one page in memory rather than all of them. The response is already a 200 by the time a
  // page is read, so a failure must error the stream — ending it normally hands over a file that just stops,
  // with nothing to say it is incomplete.
  const encoder = new TextEncoder();
  const d1 = c.env.DB;
  const PAGE = 2000;
  let afterId = 0;
  let headerSent = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (!headerSent) {
          headerSent = true;
          controller.enqueue(encoder.encode(csvLine([...EXPORT_COLUMNS])));
          return;
        }
        // no loan limit: the whole stream is one invocation, so smaller pages would spend queries and save no CPU
        const page = await exportRows(d1, scope, afterId, PAGE, libNames, people);
        if (!page.count) return controller.close();
        controller.enqueue(encoder.encode(page.csv));
        afterId = page.lastId;
        if (!page.more) controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });
  return new Response(body, { headers });
});

export default importexport;
