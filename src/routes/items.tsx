import { Hono, type Context } from 'hono';
import type { CustomField, Item, ItemStatus, MediaType, NewItem } from '../db/schema';
import { ITEM_STATUSES, MEDIA_TYPES } from '../db/schema';
import {
  activeLoansForItem,
  addPastRead,
  applyGameFill,
  applyPressingFill,
  addPurchaseLink,
  deletePurchaseLink,
  existingForWant,
  itemPageLog,
  setWant,
  wantsAndLinks,
  addProgress,
  closeRead,
  createItemWithTags,
  deleteItem,
  deletePlay,
  deleteProgress,
  deleteRead,
  deleteReview,
  getItem,
  getLibrary,
  getPlay,
  getProgressEntry,
  getRead,
  getSeries,
  getReview,
  getSiteSettings,
  listLibraries,
  listPeople,
  logPlay,
  moveRead,
  moveReview,
  pastLoansForItem,
  playLog,
  setPlayPlayers,
  readingLog,
  seriesNames,
  seriesWithVolumes,
  startRead,
  tagsForItem,
  TRASH_DAYS,
  updateItemWithTags,
  updateRead,
  updateReview,
  type Actor,
  type ReadEntry,
  type ReviewEntry,
  setCover,
  editionsOf,
  getLibraryAndSettings,
  addQuote,
  getQuote,
  updateQuote,
  deleteQuote,
  markNotOwnedUnlessLent,
  markOwnedUnlessBorrowed,
  openBorrowLender,
  openReadPages,
  quoteCount,
  historyOf,
  itemHistoryStatements,
  listCustomFields,
  type Writer,
} from '../db/queries';
import type { AppEnv } from '../env';
import { scanQueueOwner } from '../lib/auth';
import { isRecord, parseGrade } from '../lib/condition';
import { deleteCover, isAppleUrl, isDiscogsUrl, isLocalInstance, isUploadableCover, storeCover, storeUploadedCover } from '../lib/covers';
import { bggIdOf, fillGame, type GameFill } from '../lib/games';
import { hasPlayers, isPlayable, MAX_PLAYS_PER_ITEM, playDateProblem, playersFromForm, RECENT_PLAYS } from '../lib/plays';
import { fillPressing, recordBarcode, releaseIdOf, type Filled } from '../lib/pressing';
import { en, type StringKey } from '../i18n/strings';
import type { Translator } from '../i18n';
import { checkPurchaseLink, MAX_LINKS_PER_ITEM } from '../lib/links';
import { isCurrencyCode, isStoredPrice, parseMoney } from '../lib/money';
import { MAX_PROGRESS_PER_READ, parseProgressInput } from '../lib/progress';
import { isReadStatus, readDateProblem, summarizeReads, type ReadDraft } from '../lib/reads';
import { reviewText } from '../lib/reviews';
import { cleanSeriesName, formatSeriesNumber, parseSeriesNumber, seriesNameProblem, type SeriesDraft } from '../lib/series';
import { itemTextProblem, MAX_DETAILS_JSON, MAX_LOAN_CONTACT, MAX_LOAN_NAME, MAX_REVIEW, MAX_TAGS_PER_ITEM, tagsProblem, textProblem, type TooLong } from '../lib/limits';
import { parseDetails } from '../lib/share';
import { customEntries, customFromForm, parseCustom, type FormCustom } from '../lib/custom';
import { bggRefresh, discogsPressing, recordCover } from '../metadata';
import {
  accNo,
  BuySection,
  buyIsShown,
  CopiesPill,
  Cover,
  DetailsList,
  Grade,
  HoldingPill,
  ItemForm,
  MarkNotOwnedButton,
  MarkOwnedButton,
  Money,
  type PriceFieldProps,
  ItemStatusPills,
  LendingHistory,
  AllPlays,
  PlayersFields,
  Pagination,
  PlaysSection,
  PressingSwap,
  LinkedText,
  ReadingSection,
  RecordDetails,
  ReadsByPerson,
  ReviewAdded,
  ReviewsSection,
  stars,
  type Person,
  type Viewer,
  WantBar,
  WantedPill,
  BorrowedFrom,
  BorrowedPill,
  formatName,
  FormatPills,
  LanguagePill,
  ItemHistory,
  CustomProps,
} from '../views/components';
import { Fill, lengthUnit, mediaLabel, useI18n } from '../views/i18n';
import { page, partial, todayOf } from '../views/layout';
import { CreatorLinks } from '../views/creators';
import { CoverPhotoForm, PHOTO_REFUSED } from '../views/cover-photo';
import { cleanEdition, FORMATS, formatsFromPressing, formatsOf, MAX_EDITIONS_PER_ITEM, normalizeFormats, type EditionDraft } from '../lib/formats';
import { isLanguageCode } from '../lib/language';
import { QuotesSection } from '../views/quotes';
import { cleanQuote, MAX_QUOTES_PER_ITEM, type QuoteDraft } from '../lib/quotes';
import { BggAttribution, BookCredit, bookCredit, fromBgg } from '../views/attribution';
import { itemComments } from './comments';
import { recommendOnItemPage } from './recommendations';
import { SeriesSection } from '../views/series';
import { ledgerDate } from '../lib/dates';

const items = new Hono<AppEnv>();

/** The signed-in person, as the reading and review routes check them: their own, or anyone's for an admin (§16 #43). */
/** Who is writing (§16 #84): the signed-in member, with the key that says it is still their account (#56). */
export function writerOf(c: Context<AppEnv>): Writer {
  const user = c.get('user');
  return { id: user.id, sessionKey: user.sessionKey };
}

function viewerOf(c: Context<AppEnv>): Viewer & Actor {
  const user = c.get('user');
  return { id: user.id, admin: user.role === 'admin' };
}

/**
 * Whether the book's page shows people: once the household has more than one member, or anyone but the viewer has
 * read or reviewed it (a member removed since, say). A household of one sees the page as it always was.
 */
const showsPeople = (people: Person[], viewer: Viewer, log: { reads: ReadEntry[]; reviews: ReviewEntry[] }) =>
  people.length > 1 || log.reads.some((r) => r.readerId !== viewer.id) || log.reviews.some((r) => r.userId !== viewer.id);

/**
 * The item as one person's edit form shows it (§16 #43): their reading — the status and dates of their read that
 * decides their status, their finishes, whether they're reading it again — and their rating and review, over the
 * household's item. The form edits exactly these, whoever else has read or reviewed it.
 */
function personalItem(item: Item, log: { reads: ReadEntry[]; reviews: ReviewEntry[] }, person: number): Item {
  // summarizeReads takes reads in insertion order
  const mine = log.reads.filter((r) => r.readerId === person).sort((a, b) => a.id - b.id);
  const review = log.reviews.find((r) => r.userId === person);
  return { ...item, ...summarizeReads(mine), rating: review?.rating ?? null, review: review?.review ?? null };
}

/**
 * The sentences src/lib's checks refuse a value with. They are written there in English, for the import and the
 * API as much as for these pages, so a page says one in its own language by the key whose English it is (§16 #93).
 */
const REFUSALS: readonly StringKey[] = [
  'problem.dates',
  'problem.read_future',
  'problem.read_open_end',
  'problem.read_order',
  'problem.play_date',
  'problem.play_future',
  'problem.link_empty',
  'problem.link_spaces',
  'problem.link_whole',
  'problem.link_web',
  'problem.link_site',
  'problem.link_login',
  'problem.link_long',
  'problem.price_negative',
  'problem.price_number',
  'problem.price_whole',
  'problem.price_decimals',
  'problem.price_big',
  'problem.custom_bool',
  'problem.custom_date',
  'problem.custom_long',
  'problem.photo',
];

/** A check's English sentence in the page's language, what it names (a currency, a limit, a field) carried over; one no key has stays as it is. */
export function refusalText({ t }: Translator, sentence: string): string {
  for (const key of REFUSALS) {
    const [parts, names] = [en[key].split(/\{\w+\}/), [...en[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]!)];
    const found = new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.+)')}$`, 's').exec(sentence);
    if (found) return t(key, Object.fromEntries(names.map((name, i) => [name, found[i + 1]!])));
  }
  return sentence;
}

/** refusalText() over a check's answer, which is null when nothing is wrong. */
const refusalOf = (i18n: Translator, sentence: string | null): string | null => (sentence === null ? null : refusalText(i18n, sentence));

/** Each text field as its refusal names it (§16 #123): the words its label on the form has, as far as they go. */
const TEXT_FIELD: Record<string, StringKey> = {
  title: 'column.title',
  originalTitle: 'itemform.original_title',
  creators: 'itemform.creators',
  publisher: 'item.publisher',
  location: 'item.location',
  published: 'problem.field_published',
  isbn13: 'item.isbn13',
  isbn10Upc: 'item.isbn10',
  description: 'itemform.description',
  notes: 'problem.field_notes',
  review: 'item.review',
  tags: 'bulk.tag',
  seriesName: 'problem.field_series',
  details: 'itemform.details_json',
};

/** tooLongSentence() (src/lib/limits.ts) in the page's language: the field by name, its length, and the most it takes. */
function tooLongText({ t }: Translator, p: TooLong): string {
  const count = (n: number) => n.toLocaleString('en-US');
  return t('problem.too_long', { field: Object.hasOwn(TEXT_FIELD, p.field) ? t(TEXT_FIELD[p.field]!) : p.label, count: count(p.length), max: count(p.max) });
}

/** The form's custom fields as customFromForm() reads them, what's wrong with one said in the page's language. */
function formCustom(i18n: Translator, body: Record<string, string | File>, fields: CustomField[]): FormCustom {
  const custom = customFromForm(body, fields);
  return { ...custom, problem: refusalOf(i18n, custom.problem) };
}

/**
 * What's wrong with the form's status and dates, or null (§16 #41). They describe the editor's read that decides
 * their status (§16 #43) — `existing` is the item as personalItem() shows it to them — so: a book not started has no
 * dates, one in progress no completion date, and a book they've read can't be made not started from here — their
 * reads are deleted on its page. A book they're reading again has its reading fields locked (see `rereadLocked`):
 * they describe their last finish, and changing them here would rewrite that.
 */
function formReadProblem(i18n: Translator, existing: Item | null, v: { status: ItemStatus; beganOn: string | null; completedOn: string | null }): string | null {
  const { t } = i18n;
  if (v.status === 'not_started') {
    // a book's reads are deleted on its page, one by one; anything else has no such page, so the form clears them
    if (existing && existing.status !== 'not_started' && existing.mediaType === 'book') {
      return t('problem.has_reads');
    }
    return v.beganOn || v.completedOn ? t('problem.unread_dates') : null;
  }
  if (v.status === 'in_progress' && v.completedOn) return t('problem.open_completed');
  // A finished book's status here edits its last finish. "In progress" would reopen that finish and "Abandoned" relabel
  // it a stop — the old way of saying "reading it again", which now loses a read. Its page has the controls for both.
  if (existing?.mediaType === 'book' && existing.readCount > 0) {
    if (v.status === 'in_progress') return t('problem.finished_reopen');
    if (v.status === 'abandoned') {
      return t('problem.finished_stop');
    }
  }
  // Not dead code: the guard above is for books. A record or game has no Reading section, but it can hold a finish
  // and an open read: from a Nalanda re-import, or a re-read book whose type was changed to a record. The database
  // already refuses a second open read (formReadStatements), so without this the form would answer "saved" and drop
  // the status change silently. This says why instead.
  if (v.status === 'in_progress' && existing?.rereading) return t('problem.has_open_read');
  return refusalOf(i18n, readDateProblem({ status: v.status, beganOn: v.beganOn, endedOn: v.status === 'in_progress' ? null : v.completedOn }));
}

type ParsedForm = {
  values: Omit<NewItem, 'libraryId'> & { libraryId: number };
  tags: string[];
  coverUrl: string;
  photo: File | null; // a picture taken or picked on a multipart form (§16 #73)
  editions: EditionDraft[]; // "also held as" lines, tidied (§16 #75)
  removeCover: boolean;
  // the item's series (§16 #52): null for none. `seriesSent` is the typed text, for a refused form to give back, and
  // `seriesProblem` why it can't be saved.
  series: SeriesDraft | null;
  seriesSent: { name: string; number: string };
  seriesProblem: string | null;
  /** Why a grade was refused: one off the fixed scale (§16 #55). */
  gradeProblem: string | null;
  /** Why the typed cover URL was refused: it's Discogs' image (§16 #67). */
  coverProblem: string | null;
  /** Why the tags were refused: more than an item takes. */
  tagProblem: string | null;
  /**
   * A text field over its limit (§16 #123) — the title, the creators, a tag, the series' name, the description… —
   * with the sentence that names it and its length, and the form field it is, for the form to point at. The form is
   * refused whole and shown again as typed: nothing is cut, and nothing is lost.
   */
  textProblem: { message: string; field: string } | null;
};

/** The series fields: a name, and a number that needs one. Blank both, and the item is in no series. */
function parseSeriesFields({ t }: Translator, nameRaw: string, numberRaw: string): Pick<ParsedForm, 'series' | 'seriesProblem'> {
  const name = cleanSeriesName(nameRaw);
  const number = parseSeriesNumber(numberRaw);
  if (number === undefined) return { series: null, seriesProblem: t('problem.series_number') };
  if (!name) return { series: null, seriesProblem: number === null ? null : t('problem.series_name') };
  return { series: { name, number }, seriesProblem: null };
}

type Grades = Partial<Pick<NewItem, 'mediaCondition' | 'sleeveCondition'>>;

/**
 * The form's grades (§16 #55). For a record, a field the form didn't send leaves the grade as it is; one it sent
 * blank clears it; one off the scale is refused. An item that isn't a record keeps no grade, whatever the form sent:
 * a record whose type is changed to something else loses its grades with the change — even from a form opened
 * before grades existed, which sends no grade fields at all.
 */
function formGrades({ t }: Translator, body: Record<string, string | File>, mediaType: MediaType): { grades: Grades; problem: string | null } {
  if (!isRecord(mediaType)) return { grades: { mediaCondition: null, sleeveCondition: null }, problem: null };
  const grades: Grades = {};
  let problem: string | null = null;
  if ('mediaCondition' in body) {
    const g = parseGrade(body['mediaCondition'], 'media');
    if (g === undefined) problem = t('problem.media_grade');
    else grades.mediaCondition = g;
  }
  if ('sleeveCondition' in body) {
    const g = parseGrade(body['sleeveCondition'], 'sleeve');
    if (g === undefined) problem ??= t('problem.sleeve_grade');
    else grades.sleeveCondition = g;
  }
  return { grades, problem };
}

/**
 * The form's purchase price (§16 #61), or nothing to change when the form didn't send the field — one opened before
 * prices existed, or one shown while no currency was set. Blank clears it. The amount is in the currency the form sent,
 * which may only be the household's, or the one the item's price is already in (entered before the household changed
 * currency): the form offers nothing else, and a request that sends another is refused rather than stored.
 */
function formPrice(
  i18n: Translator,
  body: Record<string, string | File>,
  household: string | null,
  existing: Item | null,
): { values: Pick<NewItem, 'purchasePrice' | 'purchaseCurrency'> | null; sent?: { amount: string; currency: string }; problem: string | null } {
  const { t } = i18n;
  if (!('purchasePrice' in body)) return { values: null, problem: null };
  const amount = typeof body['purchasePrice'] === 'string' ? body['purchasePrice'].trim() : '';
  const sentCurrency = typeof body['purchaseCurrency'] === 'string' ? body['purchaseCurrency'].trim() : '';
  const own = isStoredPrice(existing?.purchasePrice, existing?.purchaseCurrency) ? existing!.purchaseCurrency : null;
  const allowed = [own, household].filter((c): c is string => !!c && isCurrencyCode(c));
  const currency = sentCurrency ? (allowed.includes(sentCurrency) ? sentCurrency : null) : (household ?? own ?? null);
  const sent = { amount, currency: currency ?? sentCurrency };
  if (!amount) return { values: { purchasePrice: null, purchaseCurrency: null }, sent, problem: null };
  if (!currency || !isCurrencyCode(currency)) {
    return { values: null, sent, problem: household ? t('problem.price_in', { currency: household }) : t('problem.price_no_currency') };
  }
  const parsed = parseMoney(amount, currency);
  if (!parsed.ok) return { values: null, sent, problem: refusalText(i18n, parsed.problem) };
  return { values: { purchasePrice: parsed.minor, purchaseCurrency: parsed.minor === null ? null : currency }, sent, problem: null };
}

/** The price field's props, for a form shown to `c`'s user. */
const priceField = (c: Context<AppEnv>, household: string | null, price?: ReturnType<typeof formPrice>): PriceFieldProps => ({
  household,
  admin: c.get('user').role === 'admin',
  ...(price?.sent ? { sent: price.sent } : {}),
  error: price?.problem ?? null,
});

/** The "also held as" lines a form sent (`edition-<n>-<field>`), each tidied, empty ones dropped, at most MAX_EDITIONS_PER_ITEM. */
function editionsFromForm(body: Record<string, unknown>, mediaType: MediaType): EditionDraft[] {
  const out: EditionDraft[] = [];
  for (let i = 0; i < MAX_EDITIONS_PER_ITEM + 2 && out.length < MAX_EDITIONS_PER_ITEM; i++) {
    const line = cleanEdition(mediaType, {
      format: body[`edition-${i}-format`],
      isbn: body[`edition-${i}-isbn`],
      publisher: body[`edition-${i}-publisher`],
      year: body[`edition-${i}-year`],
    });
    if (line) out.push(line);
  }
  return out;
}

/** A rating from a form: half-stars 1–10, or none. */
const formRating = (raw: unknown): number | null => {
  const n = Number.parseInt(typeof raw === 'string' ? raw.trim() : '', 10);
  return Number.isFinite(n) && n >= 1 && n <= 10 ? n : null;
};

function parseItemForm(i18n: Translator, body: Record<string, string | File>): ParsedForm | null {
  const str = (k: string) => {
    const v = body[k];
    return typeof v === 'string' ? v.trim() : '';
  };
  const orNull = (v: string) => (v === '' ? null : v);
  // a textarea's text: a browser posts each line break as CR LF, and the field shows it as one character — stored as
  // one, so the count a person sees is the count the limit is checked against (§16 #123)
  const lines = (k: string) => str(k).replace(/\r\n?/g, '\n');

  const title = str('title');
  const libraryId = Number.parseInt(str('libraryId'), 10);
  if (!title || !Number.isInteger(libraryId)) return null;

  const mediaType = (MEDIA_TYPES as readonly string[]).includes(str('mediaType'))
    ? (str('mediaType') as MediaType)
    : 'other';
  const status = (ITEM_STATUSES as readonly string[]).includes(str('status'))
    ? (str('status') as ItemStatus)
    : 'not_started';
  const lengthNum = Number.parseInt(str('length').replace(/\D/g, ''), 10);
  const copiesNum = Number.parseInt(str('copies').replace(/\D/g, ''), 10);

  // keep details lossless: invalid JSON from the advanced box is discarded, not saved broken
  const detailsSent = str('details');
  const detailsObj = parseDetails(detailsSent || '{}');
  // the dedicated "Reviewed in" field owns reviewed_in — blank field clears it
  delete detailsObj['reviewed_in'];
  const reviewedIn = str('reviewedIn')
    .split(/[\n,]+/)
    .map((u) => u.trim())
    .filter((u) => /^https?:\/\//.test(u));
  if (reviewedIn.length) detailsObj['reviewed_in'] = reviewedIn;
  const details = JSON.stringify(detailsObj);
  const { grades, problem: gradeProblem } = formGrades(i18n, body, mediaType);
  const tags = str('tags').split(',').map((t) => t.trim()).filter(Boolean);

  const values: ParsedForm['values'] = {
      libraryId,
      mediaType,
      title,
      creators: orNull(str('creators')),
      isbn13: orNull(str('isbn13').replace(/\D/g, '')),
      isbn10Upc: orNull(str('isbn10Upc')),
      publisher: orNull(str('publisher')),
      published: orNull(str('published')),
      description: orNull(lines('description')),
      length: Number.isFinite(lengthNum) && lengthNum > 0 ? lengthNum : null,
      status,
      rating: formRating(body['rating']),
      review: orNull(lines('review')),
      notes: orNull(lines('notes')),
      // where it lives (§16 #51): free text, one line — a pasted line break would only hide half of it
      location: orNull(str('location').replace(/\s+/g, ' ')),
      // its language (§16 #76): a code of ours, else null here and the household's in the handler; the original title as written
      language: isLanguageCode(str('language')) ? str('language') : null,
      originalTitle: orNull(str('originalTitle').replace(/\s+/g, ' ')),
      copies: Number.isFinite(copiesNum) && copiesNum >= 0 ? copiesNum : 1, // 0 = cataloged, not owned
      beganOn: orNull(str('beganOn')),
      completedOn: orNull(str('completedOn')),
      details,
      // held as (§16 #75): the kind's checkboxes (`format-<code>`), plus what a provider's hidden field said
      formats: normalizeFormats(mediaType, [
        ...FORMATS[mediaType].filter((f) => str(`format-${f.code}`) === '1').map((f) => f.code),
        ...str('formats').split(','),
      ]),
      ...grades,
  };
  // every free-text field against its limit (§16 #123), the first over it named: the item's own columns, a tag, the
  // series' name, the details box
  const long =
    itemTextProblem(values) ?? tagsProblem(tags) ?? seriesNameProblem(str('seriesName')) ?? textProblem('details', 'details JSON', detailsSent, MAX_DETAILS_JSON);
  return {
    values,
    editions: editionsFromForm(body, mediaType),
    tags,
    // the most tags one item takes from the form (src/lib/limits.ts; a tag's own length is refused by name, as any text)
    tagProblem: tags.length > MAX_TAGS_PER_ITEM ? i18n.t('problem.tags_many', { max: MAX_TAGS_PER_ITEM }) : null,
    textProblem: long && { message: tooLongText(i18n, long), field: long.field },
    coverUrl: str('coverUrl'),
    // a photo taken or a file picked (§16 #73): a File from a multipart form, else nothing
    photo: body['photo'] instanceof File && body['photo'].size > 0 ? body['photo'] : null,
    removeCover: str('removeCover') === '1',
    ...parseSeriesFields(i18n, str('seriesName'), str('seriesNumber')),
    seriesSent: { name: str('seriesName'), number: str('seriesNumber') },
    gradeProblem,
    // A Discogs result's own form never sends its image now, and one from a page rendered before that is ignored on
    // save (POST /items): only a URL someone typed is refused with the reason, and only Discogs' image. A URL on a
    // host no cover is fetched from (an address by number, this machine — fetchCover) saves the item without a cover.
    coverProblem:
      body['source'] !== 'discogs' && isDiscogsUrl(str('coverUrl'))
        ? i18n.t('problem.discogs_cover')
        : isAppleUrl(str('coverUrl'))
          ? i18n.t('problem.apple_cover') // §16 #134
          : null,
  };
}

/**
 * Why the form can't be saved — a grade off the scale (§16 #55), Discogs' image (§16 #67), a photo that isn't one
 * (§16 #73), its reading, its series, or its tags — or null.
 */
const formProblem = (readProblem: string | null, parsed: ParsedForm, photoProblem: string | null = null) =>
  parsed.textProblem?.message ?? parsed.gradeProblem ?? parsed.coverProblem ?? photoProblem ?? readProblem ?? parsed.seriesProblem ?? parsed.tagProblem;

/** The form field a refusal is about, when it is a text over its limit: the form marks that one. */
const textErrorField = (problem: string, parsed: ParsedForm): string | null =>
  parsed.textProblem && problem === parsed.textProblem.message ? parsed.textProblem.field : null;

/** A photo on the form that can't be a cover: said back on the form, tied to its field, rather than silently kept out. */
const photoProblemOf = async (i18n: Translator, parsed: ParsedForm): Promise<string | null> =>
  parsed.photo && !(await isUploadableCover(parsed.photo)) ? refusalText(i18n, PHOTO_REFUSED) : null;

/** The form's status and dates, as the read they describe. */
const readFields = (v: ParsedForm['values']) => ({ status: v.status ?? 'not_started', beganOn: v.beganOn ?? null, completedOn: v.completedOn ?? null });

/** What a refused form shows again: what was submitted, over the item as it stands (or nothing, for a new one). */
const formItem = (existing: Item | null, v: ParsedForm['values']): Item =>
  ({ ...(existing ?? { id: 0, coverKey: null, readCount: 0, rereading: false }), ...v }) as Item;

/**
 * A book the editor is reading again: their form's status and dates describe their last finish, and are shown
 * locked — the re-read is started, finished and corrected on the book's page. A form that sends them anyway (opened
 * before the re-read began) may only send them unchanged. `item` is the editor's view (personalItem).
 */
const rereadLocked = (item: Item) => item.mediaType === 'book' && item.rereading;

items.post('/items', async (c) => {
  const i18n = c.get('i18n');
  const { t } = i18n;
  const body = await c.req.parseBody();
  // The Add page's review list posts here with htmx and gets the entry back, added; everything else is redirected.
  const htmx = !!c.req.header('HX-Request');
  // A scan held offline carries the stamp of whoever its review list was shown to (ARCH.md §16 #48). Someone else
  // signed in since, in this tab or another, can't add it as theirs.
  const heldFor = body['scanOwner'];
  if (heldFor !== undefined && heldFor !== (await scanQueueOwner(c.env.SESSION_SECRET ?? '', c.get('user')))) {
    return c.text(t('problem.scan_owner'), 409);
  }
  const parsed = parseItemForm(i18n, body);
  if (!parsed) return c.text(t('problem.title_shelf'), 400);
  // the shelf and the household's settings in one call: every added item takes the household's language unless the
  // form or its source said (§16 #76), and a price is read in the household's currency
  const { library: lib, settings: site, customFields } = await getLibraryAndSettings(c.env.DB, parsed.values.libraryId);
  if (!lib) return c.text(t('problem.no_shelf'), 400);
  parsed.values.language ??= site.language;
  // the household's custom fields (§16 #95), each value read by its kind; a form that carried none writes nothing
  const custom = formCustom(i18n, body, customFields);
  if (custom.values) parsed.values.custom = JSON.stringify(custom.values);

  // "Log — not owned" on scan/search results: a copies=0 reading-log entry,
  // landing on the edit form so rating/review/status go in immediately.
  const logOnly = body['logOnly'] === '1';
  if (logOnly) parsed.values.copies = 0;
  // "Want to read" / "Want" on a scan or search result (§16 #53): onto the adder's want list. Already in the catalog —
  // a book by ISBN-13, a record by barcode or Discogs id, a game by BGG id — the want goes on that item, with no second
  // copy; otherwise it joins as Not owned, as a Goodreads import's books do, and the want rides in its insert's batch.
  const want = body['want'] === '1';
  if (want) {
    const existing = await existingForWant(c.env.DB, {
      mediaType: parsed.values.mediaType ?? 'other',
      isbn13: parsed.values.isbn13,
      isbn10Upc: parsed.values.isbn10Upc,
      details: parseDetails(parsed.values.details),
    });
    if (existing) {
      await setWant(c.env.DB, existing, c.get('user').id, true);
      // the review list's Want gets its entry back, as its Add does: a redirect reads there as a lapsed session
      if (htmx) return partial(c, <ReviewAdded id={existing} title={parsed.values.title} shelf={lib.name} want="existing" />);
      return c.redirect(`/items/${existing}`);
    }
    parsed.values.copies = 0;
  }

  // a price is read only from a form that has the field: a scan's or a search result's add costs no extra call
  const household = 'purchasePrice' in body ? site.currency : null;
  const price = formPrice(i18n, body, household, null);
  if (price.values) Object.assign(parsed.values, price.values);
  const photoProblem = await photoProblemOf(i18n, parsed);
  const problem = formProblem(formReadProblem(i18n, null, readFields(parsed.values)), parsed, photoProblem) ?? price.problem ?? custom.problem;
  if (problem && htmx) return c.text(problem, 400);
  if (problem) {
    const [libs, people, names, currency] = await Promise.all([
      listLibraries(c.env.DB),
      listPeople(c.env.DB),
      seriesNames(c.env.DB),
      // read above only when the form had a price field; the form shown back always has one
      'purchasePrice' in body ? household : site.currency,
    ]);
    c.status(400);
    return page(
      c,
      t('add.submit'),
      <>
        <div class="page-head">
          <h1>{t('add.submit')}</h1>
        </div>
        <ItemForm
          libraries={libs}
          action="/items"
          submitLabel={t('add.submit')}
          item={formItem(null, parsed.values)}
          tags={parsed.tags}
          coverUrl={parsed.coverUrl}
          error={problem}
          errorField={textErrorField(problem, parsed)}
          coverError={problem === parsed.coverProblem}
          photoError={problem === photoProblem}
          perMember={people.length > 1}
          series={parsed.seriesSent}
          seriesNames={names}
          money={priceField(c, currency, price)}
          editions={parsed.editions}
          language={site.language}
          customFields={customFields}
          custom={custom.shown}
          customErrorField={problem === custom.problem ? custom.problemField : null}
        />
      </>,
      libs, // nothing was written: the sidebar's list too (§16 #68)
    );
  }

  // A Discogs result: one request for its release, before anything is written, for the tracklist and the full
  // pressing the search result lacked (§16 #55). A failure adds the record as the search described it.
  if (body['source'] === 'discogs' && isRecord(parsed.values.mediaType) && c.env.DISCOGS_TOKEN) {
    const releaseId = releaseIdOf(parseDetails(parsed.values.details));
    const found = releaseId ? await discogsPressing(c.env, { releaseId }) : null;
    if (found?.ok) {
      const v = parsed.values;
      const fill = fillPressing(
        { details: v.details ?? '{}', publisher: v.publisher ?? null, published: v.published ?? null, length: v.length ?? null },
        found.pressing,
        'add',
      );
      Object.assign(v, { details: fill.details, publisher: fill.publisher, published: fill.published, length: fill.length });
    }
    // the carrier Discogs names — LP, CD, cassette — as the record's formats, unless the form already said (§16 #75)
    if (!parsed.values.formats) {
      const pressing = parseDetails(parsed.values.details)['format'];
      parsed.values.formats = normalizeFormats(parsed.values.mediaType ?? 'vinyl', formatsFromPressing(typeof pressing === 'string' ? pressing : null));
    }
  }

  // A record from a Discogs result takes its cover from the Cover Art Archive, or has none: never the image the result
  // showed, which is Discogs' Restricted Data (§16 #67). A cover URL typed into the form is the person's own.
  const coverKey =
    parsed.photo
      ? await storeUploadedCover(c.env.COVERS, parsed.photo)
      : body['source'] === 'discogs' && isRecord(parsed.values.mediaType)
      ? (
          await recordCover(
            {
              barcode: recordBarcode({ isbn13: parsed.values.isbn13 ?? null, isbn10Upc: parsed.values.isbn10Upc ?? null }),
              musicbrainzId: parseDetails(parsed.values.details)['musicbrainz_id'],
              title: parsed.values.title,
              creators: parsed.values.creators,
            },
            (url) => storeCover(c.env.COVERS, url),
          )
        ).key
      : await storeCover(c.env.COVERS, parsed.coverUrl, { local: isLocalInstance(c.req.url) }); // a typed URL: a public host only
  let id: number;
  try {
    // its status, dates, rating and review become the adder's read and review (added_by)
    id = await createItemWithTags(
      c.env.DB,
      { ...parsed.values, coverKey, addedBy: c.get('user').id },
      parsed.tags,
      parsed.series,
      { ...(want ? { wantedBy: c.get('user').id } : {}), editions: parsed.editions },
    );
  } catch (err) {
    c.executionCtx.waitUntil(deleteCover(c.env.COVERS, coverKey)); // nothing points at it
    throw err;
  }
  if (htmx && !logOnly) return partial(c, <ReviewAdded id={id} title={parsed.values.title} shelf={lib.name} want={want ? 'new' : undefined} />);
  return c.redirect(logOnly ? `/items/${id}/edit` : `/items/${id}`);
});

/** What "Refresh from Discogs" came back with (§16 #55), by the code its redirect carries. Never text from the URL. */
const DISCOGS_NOTICE: Record<string, StringKey> = {
  nothing: 'refresh.discogs_nothing',
  not_found: 'refresh.discogs_not_found',
  busy: 'refresh.discogs_too_busy',
  refused: 'refresh.discogs_refused',
  unavailable: 'refresh.discogs_unavailable',
  changed: 'refresh.discogs_changed',
  nosource: 'refresh.discogs_no_source',
  notoken: 'refresh.discogs_no_token',
};

const FILLED_LABEL: Record<string, StringKey> = {
  discogs_id: 'filled.release_id',
  label: 'filled.label',
  catno: 'filled.catno',
  country: 'filled.country',
  year: 'filled.year',
  format: 'filled.format',
  genres: 'filled.genres',
  tracklist: 'filled.tracklist',
  publisher: 'filled.publisher',
  published: 'filled.published',
  length: 'filled.length',
};

/** The fields a refresh filled, by the names its table has for them — "label, country" — or "nothing new". */
const filledFields = ({ t }: Translator, labels: Record<string, StringKey>, filled: string[]): string =>
  filled.filter((f) => Object.hasOwn(labels, f)).map((f) => t(labels[f]!)).join(', ') || t('refresh.nothing_new');

/**
 * The sentence for a refresh's code: only the fixed ones above, and only the field names it knows. `filled` is what
 * was written, `byBarcode` whether the release was found by a barcode search, `details` the record's as they stand.
 */
function discogsSentence(i18n: Translator, code: string, filled: string[], byBarcode: boolean, details: Record<string, unknown>): string | null {
  const { t } = i18n;
  // found by barcode: a search result has no tracklist, but the release id it stored fetches one next time — a
  // promise only while there is a usable id to fetch it by (a hand-typed discogs_id that isn't one keeps the barcode)
  const more = byBarcode && !Array.isArray(details['tracklist']) && releaseIdOf(details) ? ` ${t('refresh.discogs_again')}` : '';
  if (code === 'filled') return t('refresh.discogs_filled', { fields: filledFields(i18n, FILLED_LABEL, filled) }) + more;
  const notice = Object.hasOwn(DISCOGS_NOTICE, code) ? t(DISCOGS_NOTICE[code]!) : null;
  return notice ? notice + (code === 'nothing' ? more : '') : null;
}

/** The sentence for the code the no-script redirect carries, on the page it lands on. Never text from the URL. */
function discogsNotice(c: Context<AppEnv>, details: Record<string, unknown>): string | null {
  const code = c.req.query('discogs');
  if (!code) return null;
  return discogsSentence(c.get('i18n'), code, (c.req.query('f') ?? '').split(','), c.req.query('via') === 'barcode', details);
}

/**
 * Where a refresh's result is said: a live region (an <output>, role "status") that stays on the page while the
 * section beside it is swapped, so htmx fills it out of band and a screen reader hears it — one inserted with its
 * words already in isn't reliably read. The no-script redirect's page shows its sentence here too.
 */
const RefreshStatus = ({ id, notice }: { id: string; notice: string | null }) => (
  <output id={id} class="notice refresh-status" aria-live="polite">
    {notice}
  </output>
);

/**
 * A Refresh button's form. With htmx it swaps `target` in place (§16 #55, #60), its button disabled until the answer
 * is in — one click, one request — and public/app.js says "Asking …" (`busy`) in the live region while it waits, and a
 * fixed sentence there if the request fails. Without script it posts and the handler redirects back.
 */
function RefreshForm({ action, target, status, busy, cls, label, hint }: { action: string; target: string; status: string; busy: string; cls: string; label: string; hint: string }) {
  return (
    <form
      method="post"
      action={action}
      class={`inline-form ${cls}`}
      hx-post={action}
      hx-target={`#${target}`}
      hx-swap="outerHTML"
      hx-disabled-elt="find button"
      data-refresh-status={status}
      data-refresh-busy={busy}
    >
      {/* keeps its id: nothing replaces it, and focus stays on it */}
      <button type="submit" class="btn" id={`${cls}-button`}>
        {label}
      </button>
      <small class="muted">{hint}</small>
    </form>
  );
}

/** The Refresh button, or why there isn't one — and where its result is said. */
function DiscogsRefresh({ item, token, notice }: { item: Item; token: boolean; notice: string | null }) {
  const { t } = useI18n();
  const lookup = !!releaseIdOf(parseDetails(item.details)) || !!recordBarcode(item);
  return (
    <>
      <RefreshStatus id="discogs-status" notice={notice} />
      {!token ? (
        notice ? null : <p class="muted discogs-note">{t('refresh.discogs_no_token')}</p>
      ) : !lookup ? (
        notice ? null : <p class="muted discogs-note">{t('refresh.discogs_need')}</p>
      ) : (
        <RefreshForm
          action={`/items/${item.id}/discogs`}
          target="pressing-body"
          status="discogs-status"
          busy={t('refresh.discogs_busy')}
          cls="discogs-refresh"
          label={t('refresh.discogs')}
          hint={t('refresh.discogs_hint')}
        />
      )}
    </>
  );
}

/** What "Refresh from BGG" came back with (§16 #60), by the code its redirect carries. Never text from the URL or BGG. */
const BGG_NOTICE: Record<string, StringKey> = {
  nothing: 'refresh.bgg_nothing',
  not_found: 'refresh.bgg_not_found',
  busy: 'refresh.bgg_too_busy',
  refused: 'refresh.bgg_refused',
  unavailable: 'refresh.bgg_unavailable',
  changed: 'refresh.bgg_changed',
  noid: 'refresh.bgg_no_id',
  notoken: 'refresh.bgg_no_token',
};

const BGG_FILLED_LABEL: Record<string, StringKey> = {
  players_min: 'filled.players_min',
  players_max: 'filled.players_max',
  playtime_min: 'filled.playtime_min',
  playtime_max: 'filled.playtime_max',
  weight: 'filled.weight',
  length: 'filled.length',
};

/** The sentence for a refresh's code: only the fixed ones above, and only the field names it knows. */
function bggSentence(i18n: Translator, code: string, filled: string[]): string | null {
  if (code === 'filled') return i18n.t('refresh.bgg_filled', { fields: filledFields(i18n, BGG_FILLED_LABEL, filled) });
  return Object.hasOwn(BGG_NOTICE, code) ? i18n.t(BGG_NOTICE[code]!) : null;
}

/** The sentence for the code the no-script redirect carries, on the page it lands on. Never text from the URL. */
function bggNotice(c: Context<AppEnv>): string | null {
  const code = c.req.query('bgg');
  if (!code) return null;
  return bggSentence(c.get('i18n'), code, (c.req.query('f') ?? '').split(','));
}

/** A board game's details list: what "Refresh from BGG" swaps in place. */
const GameDetailsList = ({ details }: { details: Record<string, unknown> }) => (
  <div id="game-details">{Object.keys(details).length ? <DetailsList details={details} /> : <p class="muted">{useI18n().t('detail.none')}</p>}</div>
);

/** A board game's details, with the Refresh button — or why there isn't one — below them, and where its result is said. */
function GameDetails({ item, details, token, notice }: { item: Item; details: Record<string, unknown>; token: boolean; notice: string | null }) {
  const { t } = useI18n();
  const lookup = !!bggIdOf(details);
  return (
    <div class="detail-section" id="details">
      <p class="eyebrow">{t('item.details')}</p>
      <GameDetailsList details={details} />
      <RefreshStatus id="bgg-status" notice={notice} />
      {!token ? (
        notice ? null : <p class="muted bgg-note">{t('refresh.bgg_no_token')}</p>
      ) : !lookup ? (
        notice ? null : <p class="muted bgg-note">{t('refresh.bgg_need')}</p>
      ) : (
        <RefreshForm
          action={`/items/${item.id}/bgg`}
          target="game-details"
          status="bgg-status"
          busy={t('refresh.bgg_busy')}
          cls="bgg-refresh"
          label={t('refresh.bgg')}
          hint={t('refresh.bgg_hint')}
        />
      )}
    </div>
  );
}

/**
 * Published, publisher and length: the item page's props that "Refresh from Discogs" and "Refresh from BGG" can fill,
 * grouped under one id so a refresh's answer swaps them out of band (`oob`). `.props-group` is `display: contents`,
 * so the rows stay in the list's grid; a <div> is a valid way to group a <dl>'s rows.
 */
function FilledProps({ item, oob }: { item: Pick<Item, 'mediaType' | 'published' | 'publisher' | 'length'>; oob?: boolean }) {
  const i18n = useI18n();
  const { t } = i18n;
  return (
    <div id="item-filled" class="props-group" hx-swap-oob={oob ? 'true' : undefined}>
      {item.published ? (
        <>
          <dt>{t('item.published')}</dt>
          <dd>{item.published}</dd>
        </>
      ) : null}
      {item.publisher ? (
        <>
          <dt>{t('item.publisher')}</dt>
          <dd>
            <a href={`/publishers/${encodeURIComponent(item.publisher.trim())}`}>{item.publisher}</a>
          </dd>
        </>
      ) : null}
      {item.length ? (
        <>
          <dt>{t('item.length')}</dt>
          <dd class="mono">
            {item.length} {lengthUnit(i18n, item.mediaType)}
          </dd>
        </>
      ) : null}
    </div>
  );
}

/**
 * The item page. `reviewError` says why a change to a review from this page was refused; `link` why a purchase link
 * was, with what was sent, so the form shows it again.
 */
async function itemPage(
  c: Context<AppEnv>,
  id: number,
  reviewError?: string,
  link?: { error: string; label: string; url: string },
  // a review's text that was refused for its length (§16 #123): its form is shown open, holding what was typed
  refusedReview?: { id: number; text: string },
) {
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const viewer = viewerOf(c);
  // "Recommend to…" (§16 #58): its queries ride in the reading log's batch — no call of their own
  const recommend = await recommendOnItemPage(c, item);
  // the item's history (§16 #84), admins only: its read rides in the reading log's batch too
  const history = viewer.admin ? itemHistoryStatements(c.env.DB, id) : [];
  const [lib, tags, loans, people, log, lent, plays, inSeries] = await Promise.all([
    getLibrary(c.env.DB, item.libraryId),
    tagsForItem(c.env.DB, id),
    activeLoansForItem(c.env.DB, id),
    listPeople(c.env.DB),
    // with its want list and purchase links, in the same call (§16 #53), and Recommend to…'s (§16 #58)
    itemPageLog(c.env.DB, id, [...recommend.statements, ...history]),
    pastLoansForItem(c.env.DB, id),
    playLog(c.env.DB, id, RECENT_PLAYS, 0, hasPlayers(item.mediaType)), // with each person's plays and wins of a game (§16 #108), in its one call
    // its series, with the viewer's own reading of every volume (§16 #52): one call, only for an item in one
    item.seriesId !== null ? seriesWithVolumes(c.env.DB, item.seriesId, viewer.id) : null,
  ]);
  const editions = log.editions; // "also held as" (§16 #75), read in the reading log's call
  const addedBy = item.addedBy ? (people.find((p) => p.id === item.addedBy) ?? null) : null;
  const grouped = showsPeople(people, viewer, log);
  const ratings = log.reviews.filter((r) => r.rating !== null).length;
  const today = todayOf(c);
  const isOverdue = (l: { dueOn: string | null }) => !!(l.dueOn && l.dueOn < today);
  const overdue = loans.some(isOverdue);
  const loan = loans[0] ?? null; // for the status pill: lent at all, and overdue if any is
  const copyFree = item.copies > loans.length;
  const details = parseDetails(item.details);
  const record = isRecord(item.mediaType);
  const discussion = await itemComments(c, item); // null unless connections are enabled and someone commented
  const recommending = recommend.render(log.extra); // null unless connections are enabled and one is active (§16 #58)
  const changes = viewer.admin ? historyOf(log.extra[recommend.statements.length]) : null;
  const i18n = c.get('i18n');
  const { t } = i18n;

  return page(
    c,
    item.title,
    <article class="item-detail">
      {/* The item's head: what it is, Edit, its tags and want — first in the article, so the title is what Tab and a
          screen reader meet first; the grid draws it beside the cover at every width (app.css, §16 #103). */}
      <header class="item-head">
        <hgroup>
          {/* the way back to its shelf, above the title (§16 #137): the Shelf row is far down a phone's page */}
          {lib ? (
            <p class="eyebrow item-shelf">
              <a href={`/libraries/${lib.id}`}>{lib.name}</a>
            </p>
          ) : null}
          <h1>{item.title}</h1>
          {item.originalTitle ? <p class="original-title muted">{item.originalTitle}</p> : null}
          {item.creators ? <CreatorLinks creators={item.creators} /> : null}
        </hgroup>
        {/* a <div>, not a <p>: a paragraph holding only a bold button reads to axe as a heading styled by hand */}
        <div class="item-head-actions">
          <a href={`/items/${item.id}/edit`} class="btn">
            {t('item.edit')}
          </a>
          <a href={`/items/${item.id}/card`} class="btn btn-quiet">
            {t('item.print_card')}
          </a>
        </div>
        {tags.length ? (
          <p class="item-tags">
            {tags.map((t) => (
              <a href={`/tags/${encodeURIComponent(t)}`} class="tag">
                {t}
              </a>
            ))}
          </p>
        ) : null}
        <WantBar item={item} wanters={log.want.wanters} viewer={viewer} />
      </header>
      <div class="item-detail-cover">
        {/* a cover opens at its full size (§16 #137) */}
        {item.coverKey ? (
          <a href={`/covers/${item.coverKey}`} class="cover-link">
            <Cover coverKey={item.coverKey} title={item.title} mediaType={item.mediaType} />
          </a>
        ) : (
          <Cover coverKey={item.coverKey} title={item.title} mediaType={item.mediaType} />
        )}
        <CoverPhotoForm itemId={item.id} hasCover={!!item.coverKey} error={c.req.query('cover') === 'refused'} />
      </div>
      <div class="item-detail-body">
        {/* What is done with it, first (§16 #137): its reading or its plays, then lending — under the title at every
            width, so on a phone they are on the first screen and not below the description. */}
        <div class="item-actions">
          {item.mediaType === 'book' ? (
            <ReadingSection item={item} reads={log.reads} entries={log.entries} today={today} viewer={viewer} people={people} grouped={grouped} />
          ) : null}
          {/* a game's or record's plays (§16 #54) — and any item's that has some, from before its type changed */}
          {isPlayable(item.mediaType) || plays.count ? (
            <PlaysSection item={item} count={plays.count} plays={plays.plays} tally={plays.tally} today={today} viewer={viewer} people={people} />
          ) : null}
          <div class={loan ? 'circulation' : 'circulation free'}>
            <p class="eyebrow">{t('item.circulation')}</p>
            {item.copies === 0 && !loans.length ? (
              <p class="muted">{t('item.nothing_to_lend')}</p>
            ) : null}
            {/* borrowed from someone not on Nalanda (§16 #82): the mirror of a loan, on an item not owned */}
            {item.copies === 0 ? <BorrowedFrom itemId={item.id} borrows={log.borrows} today={today} /> : null}
            {/* every open loan: with two copies out, both borrowers show, each with its own return */}
            {loans.map((l) => (
              <form method="post" action={`/loans/${l.id}/return`} class="inline-form">
                <span class={isOverdue(l) ? 'error' : undefined}>
                  {/* the sentence's order is the translation's: the borrower, the copy and the date go where it puts them */}
                  <Fill
                    text={t('item.lent_line')}
                    with={{
                      borrower: <strong>{l.borrower}</strong>,
                      edition: l.edition ? <> ({formatName(i18n, l.edition).toLowerCase()})</> : '',
                      date: <span class="mono">{l.loanedOn}</span>,
                    }}
                  />
                  {l.dueOn ? <Fill text={t('item.lent_due')} with={{ date: <span class="mono">{l.dueOn}</span> }} /> : null}
                  {/* said in words, not by the vermilion alone */}
                  {isOverdue(l) ? <strong>{t('item.lent_overdue')}</strong> : null}
                </span>
                <button type="submit" class="btn">
                  {t('item.mark_returned')}
                </button>
              </form>
            ))}
            {copyFree ? (
              <form method="post" action={`/items/${item.id}/loan`} class="inline-form lend-form">
                <input name="borrower" placeholder={t('item.borrower')} aria-label={t('item.borrower')} maxlength={MAX_LOAN_NAME} required />
                <input name="contact" placeholder={t('item.contact')} aria-label={t('item.contact')} maxlength={MAX_LOAN_CONTACT} />
                {/* which copy, when the item is held in more than one form (§16 #75) */}
                {formatsOf(item).length > 1 ? (
                  <select name="edition" aria-label={t('item.which_copy')}>
                    <option value="">{t('item.which_copy_q')}</option>
                    {formatsOf(item).map((code) => (
                      <option value={code}>{formatName(i18n, code)}</option>
                    ))}
                  </select>
                ) : null}
                <label>
                  <span class="muted">{t('item.due')}</span>
                  <input type="date" name="dueOn" aria-label={t('item.due_date')} />
                </label>
                <button type="submit">{t('item.lend')}</button>
              </form>
            ) : null}
          </div>
        </div>

        <dl class="props">
          <dt>{t('item.accession')}</dt>
          <dd class="mono">{accNo(item.id)}</dd>
          <dt>{t('item.shelf')}</dt>
          <dd>{lib ? <a href={`/libraries/${lib.id}`}>{lib.name}</a> : '—'}</dd>
          <dt>{t('item.type')}</dt>
          <dd>
            {lib ? <a href={`/libraries/${lib.id}?type=${item.mediaType}`}>{mediaLabel(i18n, item.mediaType)}</a> : mediaLabel(i18n, item.mediaType)} <FormatPills formats={formatsOf(item)} /> <LanguagePill language={item.language} household={log.householdLanguage} />
          </dd>
          {editions.length ? (
            <>
              <dt>{t('item.also_held_as')}</dt>
              <dd>
                <ul class="editions-list">
                  {editions.map((e) => (
                    <li>
                      {[e.format ? formatName(i18n, e.format) : null, e.publisher, e.year].filter(Boolean).join(', ') || t('item.another_edition')}
                      {e.isbn ? <span class="mono muted"> · {e.isbn}</span> : null}
                    </li>
                  ))}
                </ul>
              </dd>
            </>
          ) : null}
          {/* a game or record has no reading status (it takes plays): the row stays only to say it's out */}
          {!isPlayable(item.mediaType) || loan ? (
            <>
              <dt>{t('item.status')}</dt>
              <dd>
                <ItemStatusPills item={item} />
                {loan ? (
                  <a href="/loans" class={overdue ? 'pill overdue' : 'pill lent'}>
                    {overdue ? t('pill.overdue') : t('pill.lent')}
                  </a>
                ) : null}
              </dd>
            </>
          ) : null}
          <dt>{t('item.holding')}</dt>
          <dd>
            <HoldingPill item={item} />
            {item.copies === 0 && log.want.wanters.length ? <WantedPill /> : null}
            {item.copies === 0 && log.borrows.some((b) => !b.returnedOn) ? <BorrowedPill /> : null}
          </dd>
          {/* where it lives (§16 #51) — private, like notes: share pages and connections never carry it */}
          {item.location ? (
            <>
              <dt>{t('item.location')}</dt>
              <dd>{lib ? <a href={`/libraries/${lib.id}?q=${encodeURIComponent(item.location)}`}>{item.location}</a> : item.location}</dd>
            </>
          ) : null}
          {/* what was paid (§16 #61): this page only — money is never on share pages or to connections */}
          {isStoredPrice(item.purchasePrice, item.purchaseCurrency) ? (
            <>
              <dt>{t('item.paid')}</dt>
              <dd>
                <Money minor={item.purchasePrice!} currency={item.purchaseCurrency} />
              </dd>
            </>
          ) : null}
          {/* the copy's own condition (§16 #55): this page only — never on share pages or to connections */}
          {record && item.mediaCondition ? (
            <>
              <dt>{t('item.media_grade')}</dt>
              <dd>
                <Grade grade={item.mediaCondition} />
              </dd>
            </>
          ) : null}
          {record && item.sleeveCondition ? (
            <>
              <dt>{t('item.sleeve_grade')}</dt>
              <dd>
                <Grade grade={item.sleeveCondition} />
              </dd>
            </>
          ) : null}
          {item.rating ? (
            <>
              <dt>{t('item.rating')}</dt>
              <dd>
                {grouped ? (
                  <a href="#reviews" class="rating">
                    {stars(item.rating)}
                  </a>
                ) : (
                  <span class="rating">{stars(item.rating)}</span>
                )}
                {/* the household's: everyone's ratings averaged, as share pages and connections see it */}
                {grouped && ratings > 1 ? <span class="muted rating-note"> {t('item.rating_average', { count: ratings })}</span> : null}
              </dd>
            </>
          ) : null}
          <FilledProps item={item} />
          {item.isbn13 ? (
            <>
              <dt>{t('item.isbn13')}</dt>
              <dd class="mono">{item.isbn13}</dd>
            </>
          ) : null}
          {item.isbn10Upc ? (
            <>
              <dt>{t('item.isbn10')}</dt>
              <dd class="mono">{item.isbn10Upc}</dd>
            </>
          ) : null}
          {item.copies > 1 ? (
            <>
              <dt>{t('item.copies')}</dt>
              <dd class="mono">{item.copies}</dd>
            </>
          ) : null}
          {/* a book's dates are its reads, in the Reading section below; a game or record has no reading dates to show */}
          {item.beganOn && item.mediaType !== 'book' && !isPlayable(item.mediaType) ? (
            <>
              <dt>{t('item.began')}</dt>
              <dd class="mono">{item.beganOn}</dd>
            </>
          ) : null}
          {item.completedOn && item.mediaType !== 'book' && !isPlayable(item.mediaType) ? (
            <>
              <dt>{t('item.completed')}</dt>
              <dd class="mono">{item.completedOn}</dd>
            </>
          ) : null}
          <dt>{t('item.added')}</dt>
          <dd class="mono">
            {ledgerDate(item.addedAt)}
            {addedBy ? ` · ${addedBy.username}` : ''}
          </dd>
        </dl>

        {/* the household's custom fields' values (§16 #95): every one set, on this page; a share page shows only the fields switched on */}
        <CustomProps entries={customEntries(item.custom, log.customFields).map((e) => ({ name: e.field.name, kind: e.field.kind, value: e.value }))} />

        {inSeries ? <SeriesSection series={inSeries.series} volumes={inSeries.volumes} currentId={item.id} /> : null}

        {item.description ? <p class="prewrap">{item.description}</p> : null}

        {record ? (
          <RecordDetails
            details={details}
            inPlace
            after={<DiscogsRefresh item={item} token={!!c.env.DISCOGS_TOKEN} notice={discogsNotice(c, details)} />}
          />
        ) : item.mediaType === 'boardgame' ? (
          <GameDetails item={item} details={details} token={!!c.env.BGG_TOKEN} notice={bggNotice(c)} />
        ) : Object.keys(details).length ? (
          <div class="detail-section">
            <p class="eyebrow">{t('item.details')}</p>
            <DetailsList details={details} />
          </div>
        ) : null}
        {fromBgg(item) ? <BggAttribution /> : null}
        {/* §16 #134: a book's details and cover, credited to where they are looked up */}
        {bookCredit(item, details, item.isbn13 ?? item.isbn10Upc) ? <BookCredit credit={bookCredit(item, details, item.isbn13 ?? item.isbn10Upc)!} /> : null}

        {buyIsShown(item, log.want.wanters) || link ? (
          <BuySection itemId={item.id} links={log.want.links} error={link?.error} label={link?.label} url={link?.url} />
        ) : null}

        {grouped ? (
          <>
            {reviewError ? <p class="error" role="alert" id="review-error">{reviewError}</p> : null}
            <ReviewsSection item={item} reviews={log.reviews} viewer={viewer} people={people} refused={refusedReview} />
          </>
        ) : item.review ? (
          <div class="detail-section">
            <p class="eyebrow">{t('item.review')}</p>
            <p class="prewrap">{item.review}</p>
          </div>
        ) : null}

        {item.mediaType === 'book' ? (
          <QuotesSection
            itemId={item.id}
            quotes={log.quotes}
            viewer={viewer}
            people={people}
            error={
              c.req.query('quote') === 'refused'
                ? t('itemquotes.err_empty')
                : c.req.query('quote') === 'full'
                  ? t('itemquotes.err_full', { max: MAX_QUOTES_PER_ITEM })
                  : undefined
            }
          />
        ) : null}

        {/* a record's or game's reads are kept from the edit form; with more than one person, here is whose they are */}
        {item.mediaType !== 'book' && grouped && log.reads.length && !isPlayable(item.mediaType) ? (
          <ReadsByPerson item={item} reads={log.reads} viewer={viewer} people={people} today={today} />
        ) : null}

        {discussion}

        {item.notes ? (
          <div class="detail-section">
            <p class="eyebrow">{t('item.notes')}</p>
            <p class="prewrap">
              <LinkedText text={item.notes} />
            </p>
          </div>
        ) : null}

        <LendingHistory loans={lent.loans} total={lent.total} />
        {changes ? <ItemHistory entries={changes} fields={log.customFields} /> : null}

        {recommending}

        {/* Edit is in the head; deleting stays down here, away from everything used every day */}
        <div class="actions">
          {/* data-confirm, never an inline handler: a translated sentence is text, and the head's listener reads it (§16 #93) */}
          <form method="post" action={`/items/${item.id}/delete`} class="inline" data-confirm={t('item.delete_confirm', { days: TRASH_DAYS })}>
            <button type="submit" class="btn-danger">
              {t('item.delete')}
            </button>
          </form>
        </div>
      </div>
    </article>,
  );
}

items.get('/items/:id', (c) => itemPage(c, Number(c.req.param('id'))));

items.get('/items/:id/edit', async (c) => {
  const { t } = c.get('i18n');
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const [libs, tags, log, people, names, current, settings, editions, customFields] = await Promise.all([
    listLibraries(c.env.DB),
    tagsForItem(c.env.DB, id),
    readingLog(c.env.DB, id),
    listPeople(c.env.DB),
    seriesNames(c.env.DB),
    item.seriesId !== null ? getSeries(c.env.DB, item.seriesId) : null,
    getSiteSettings(c.env.DB), // the household's currency, for the price field (§16 #61)
    editionsOf(c.env.DB, id), // "also held as" (§16 #75)
    listCustomFields(c.env.DB), // the household's custom fields (§16 #95)
  ]);
  return page(
    c,
    `${t('item.edit')} · ${item.title}`,
    <>
      <div class="page-head">
        <div>
          <h1>{t('itemform.edit_title')}</h1>
          <span class="sub mono">
            {accNo(item.id)} · <a href={`/items/${item.id}`}>{item.title}</a>
          </span>
        </div>
      </div>
      <ItemForm
        libraries={libs}
        action={`/items/${id}`}
        submitLabel={t('itemform.save')}
        cancelHref={`/items/${id}`}
        item={personalItem(item, log, c.get('user').id)}
        tags={tags}
        perMember={people.length > 1}
        series={current ? { name: current.name, number: item.seriesNumber !== null ? formatSeriesNumber(item.seriesNumber) : '' } : null}
        seriesNames={names}
        money={priceField(c, settings.currency)}
        editions={editions}
        language={settings.language}
        customFields={customFields}
        custom={parseCustom(item.custom)}
      />
    </>,
    libs, // the sidebar's list too (§16 #68)
  );
});

// Quick actions from the shelf table / item page: flip copies 0 ↔ 1 in place,
// no edit form. htmx-only — each swaps the clicked button (hx-swap="outerHTML")
// for the other direction's button, so the toggle round-trips.
/**
 * The Reading section after a change, with the status pill above it swapped out of band — starting, finishing or
 * stopping a read changes that too. Without htmx the form posts and lands back on the item page. The change is
 * already saved when this reads it back, so a failed read-back reloads the page rather than failing the request:
 * a retry would record the page, or add the read, twice (§16 #39).
 */
/**
 * Where a page or a play posted without htmx lands: the Now page when it came from there (`back=now`, §16 #104), the Overview (`back=home`) —
 * with which item was refused and a fixed code for why, which the page says in its own words — else the item's page.
 */
export type NowRefusal = 'page' | 'nolength' | 'full' | 'closed' | 'date' | 'plays';
const landing = (id: number, back: unknown, why?: NowRefusal) =>
  back === 'now' || back === 'home' ? (why ? `/now?refused=${id}&why=${why}` : back === 'now' ? '/now' : '/') : `/items/${id}`;

async function readingResponse(c: Context<AppEnv>, id: number, error?: string, back?: unknown, why?: NowRefusal, justFinished?: number) {
  if (!c.req.header('HX-Request')) return c.redirect(landing(id, back, why));
  let item: Item | null;
  let log: Awaited<ReturnType<typeof readingLog>>;
  let people: Person[];
  try {
    [item, log, people] = await Promise.all([getItem(c.env.DB, id), readingLog(c.env.DB, id), listPeople(c.env.DB)]);
  } catch {
    c.header('HX-Redirect', `/items/${id}`);
    return c.body(null, 200);
  }
  if (!item) return c.notFound();
  const viewer = viewerOf(c);
  // in the member's language, as the page it lands in was (§16 #93)
  return partial(
    c,
    <>
      {item.mediaType === 'book' ? (
        <ReadingSection
          item={item}
          reads={log.reads}
          entries={log.entries}
          today={todayOf(c)}
          viewer={viewer}
          people={people}
          grouped={showsPeople(people, viewer, log)}
          error={error}
          errorEdit={why === 'nolength'}
          justFinished={justFinished}
        />
      ) : (
        <ReadsByPerson item={item} reads={log.reads} viewer={viewer} people={people} today={todayOf(c)} error={error} />
      )}
      <ItemStatusPills item={item} oob={true} />
    </>,
  );
}

/** A change to someone else's reading or review, refused (§16 #43). The page never offers one; a hand-made request gets this. */
const notYours = (c: Context<AppEnv>, what: 'page' | 'read' | 'review' | 'quote') => c.text(c.get('i18n').t(`reading.not_yours_${what}`), 403);

/**
 * The book a reading route is for, or null: starting a read, adding a past one and pages are for books (the edit
 * form covers the rest). Correcting, closing, deleting and moving a read work for any item (`anyType`): a record's or
 * game's reads are someone's too, and an admin fixes them from its page (§16 #43).
 */
async function bookFor(c: Context<AppEnv>, anyType = false): Promise<Item | null> {
  const item = await getItem(c.env.DB, Number(c.req.param('id')));
  return item && (anyType || item.mediaType === 'book') ? item : null;
}

const formDate = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);

/**
 * Records a page, in the signed-in person's own open read — typed as a page or as a percentage of the book's page
 * count, which becomes a page (parseProgressInput, §16 #126; 100% is the last page, never a finish). A bad entry
 * re-renders the section with the reason — a percentage for a book with no page count with a link to set one — and
 * htmx swaps the section either way; without htmx the form posts and lands back on the item page, or on Now with the
 * refusal's code (the browser's pattern check stops most junk before it's sent).
 */
items.post('/items/:id/progress', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const { t } = c.get('i18n');
  if (item.mediaType !== 'book') return c.text(t('reading.err_books_only'), 400);

  const body = await c.req.parseBody();
  const parsed = parseProgressInput((body['page'] ?? '').toString(), item.length);
  const invalid = !parsed.ok;
  const noLength = !parsed.ok && parsed.why === 'no_length';
  // a finished or stopped book has no open read to record into: reading it again starts with "Read again"; a read
  // that holds all the pages it can takes no more
  const recorded = parsed.ok && (await addProgress(c.env.DB, id, parsed.page, c.get('user').id, todayOf(c)));
  const full = !invalid && !recorded && (await openReadPages(c.env.DB, id, c.get('user').id)) >= MAX_PROGRESS_PER_READ;
  return readingResponse(
    c,
    id,
    noLength
      ? t('reading.err_no_length')
      : invalid
        ? t('reading.err_page')
        : full
        ? t('reading.err_full', { max: MAX_PROGRESS_PER_READ.toLocaleString('en') })
        : !recorded
          ? t('reading.err_closed')
          : undefined,
    body['back'],
    noLength ? 'nolength' : invalid ? 'page' : full ? 'full' : !recorded ? 'closed' : undefined,
  );
});

/** Removes a page: its reader's, or anyone's for an admin. */
items.post('/items/:id/progress/:entryId/delete', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const viewer = viewerOf(c);
  const entry = await getProgressEntry(c.env.DB, id, Number(c.req.param('entryId')));
  if (entry && !viewer.admin && entry.ownerId !== viewer.id) return notYours(c, 'page');
  if (entry) await deleteProgress(c.env.DB, id, entry.id, viewer);
  return readingResponse(c, id);
});

// ---------- reads (ARCH.md §16 #41, #43) ----------

/**
 * Starts a read of the signed-in person's own: their first, or "Read again" on a book they've finished — which stays
 * Completed, marked re-reading. Someone else reading it doesn't stop them.
 */
items.post('/items/:id/reads/start', async (c) => {
  const item = await bookFor(c);
  if (!item) return c.notFound();
  const beganOn = formDate((await c.req.parseBody())['date']) ?? todayOf(c);
  const problem = readDateProblem({ status: 'in_progress', beganOn, endedOn: null });
  if (problem) return readingResponse(c, item.id, refusalText(c.get('i18n'), problem));
  const started = await startRead(c.env.DB, item.id, beganOn, c.get('user').id);
  return readingResponse(
    c,
    item.id,
    started ? undefined : c.get('i18n').t('reading.err_start'),
  );
});

/**
 * The read a route names, when the signed-in person may change it: 'missing' when there's no such read of this book,
 * 'refused' when it's someone else's and they aren't an admin.
 */
async function readFor(c: Context<AppEnv>, item: Item): Promise<ReadEntry | 'missing' | 'refused'> {
  const read = await getRead(c.env.DB, item.id, Number(c.req.param('readId')));
  if (!read) return 'missing';
  const viewer = viewerOf(c);
  return viewer.admin || read.readerId === viewer.id ? read : 'refused';
}

/** Finishes or stops an open read, on the date given or today — the reader's own, or anyone's for an admin. */
for (const [action, status] of [
  ['finish', 'completed'],
  ['stop', 'abandoned'],
] as const) {
  items.post(`/items/:id/reads/:readId/${action}`, async (c) => {
    const item = await bookFor(c, true);
    if (!item) return c.notFound();
    const read = await readFor(c, item);
    if (read === 'refused') return notYours(c, 'read');
    const endedOn = formDate((await c.req.parseBody())['date']) ?? todayOf(c);
    const problem = readDateProblem({ status, beganOn: null, endedOn });
    if (problem) return readingResponse(c, item.id, refusalText(c.get('i18n'), problem));
    const closed = read !== 'missing' && (await closeRead(c.env.DB, item.id, read.id, status, endedOn, viewerOf(c)));
    return readingResponse(c, item.id, closed ? undefined : c.get('i18n').t('reading.err_not_open'), undefined, undefined, closed && status === 'completed' ? (read.readerId ?? undefined) : undefined);
  });
}

/** A read of the signed-in person's from before, finished or stopped: "I also read this in 2010". */
items.post('/items/:id/reads', async (c) => {
  const item = await bookFor(c);
  if (!item) return c.notFound();
  const body = await c.req.parseBody();
  const status = body['status'] === 'abandoned' ? 'abandoned' : 'completed';
  const read: ReadDraft = { status, beganOn: formDate(body['beganOn']), endedOn: formDate(body['endedOn']) };
  const problem = readDateProblem(read);
  if (problem) return readingResponse(c, item.id, refusalText(c.get('i18n'), problem));
  const added = await addPastRead(c.env.DB, item.id, read, c.get('user').id);
  return readingResponse(c, item.id, added ? undefined : c.get('i18n').t('reading.err_reads_full'));
});

/** Corrects one read's outcome and dates — the reader's own, or anyone's for an admin. */
items.post('/items/:id/reads/:readId', async (c) => {
  const item = await bookFor(c, true);
  if (!item) return c.notFound();
  const found = await readFor(c, item);
  if (found === 'refused') return notYours(c, 'read');
  const body = await c.req.parseBody();
  if (!isReadStatus(body['status'])) return readingResponse(c, item.id, c.get('i18n').t('reading.err_outcome'));
  const read: ReadDraft = {
    status: body['status'],
    beganOn: formDate(body['beganOn']),
    endedOn: body['status'] === 'in_progress' ? null : formDate(body['endedOn']),
  };
  const problem = readDateProblem(read);
  if (problem) return readingResponse(c, item.id, refusalText(c.get('i18n'), problem));
  const updated = found !== 'missing' && (await updateRead(c.env.DB, item.id, found.id, read, viewerOf(c)));
  return readingResponse(c, item.id, updated ? undefined : c.get('i18n').t('reading.err_other_open'));
});

/** Deletes a read and the pages logged in it — the reader's own, or anyone's for an admin. */
items.post('/items/:id/reads/:readId/delete', async (c) => {
  const item = await bookFor(c, true);
  if (!item) return c.notFound();
  const read = await readFor(c, item);
  if (read === 'refused') return notYours(c, 'read');
  if (read !== 'missing') await deleteRead(c.env.DB, item.id, read.id, viewerOf(c));
  return readingResponse(c, item.id);
});

/** The member a move names, when there is one. */
async function moveTarget(c: Context<AppEnv>): Promise<Person | null> {
  const raw = (await c.req.parseBody())['to'];
  const to = typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : 0;
  return (await listPeople(c.env.DB)).find((p) => p.id === to) ?? null;
}

/**
 * Moves a read, with its pages, to another member — admins only, to fix history credited to the wrong person, such
 * as everything the upgrade to 1.3.0 gave the first admin (§16 #43).
 */
items.post('/items/:id/reads/:readId/move', async (c) => {
  const item = await bookFor(c, true);
  if (!item) return c.notFound();
  const viewer = viewerOf(c);
  const { t } = c.get('i18n');
  if (!viewer.admin) return c.text(t('reading.err_move_admin'), 403);
  const read = await getRead(c.env.DB, item.id, Number(c.req.param('readId')));
  const to = await moveTarget(c);
  if (!read || !to) return readingResponse(c, item.id, t('reading.err_move_who'));
  if (read.readerId === to.id) return readingResponse(c, item.id, t('reading.err_move_same', { name: to.username }));
  const moved = await moveRead(c.env.DB, item.id, read.id, to.id, viewer);
  return readingResponse(
    c,
    item.id,
    moved
      ? undefined
      : read.status === 'in_progress'
        ? t('reading.err_move_open', { name: to.username })
        : t('reading.err_move_full', { name: to.username }),
  );
});

// ---------- reviews (ARCH.md §16 #43) ----------

/** The review a route names, when the signed-in person may change it — as readFor. */
async function reviewFor(c: Context<AppEnv>, itemId: number): Promise<ReviewEntry | 'missing' | 'refused'> {
  const review = await getReview(c.env.DB, itemId, Number(c.req.param('reviewId')));
  if (!review) return 'missing';
  const viewer = viewerOf(c);
  return viewer.admin || review.userId === viewer.id ? review : 'refused';
}

/** Edits a review from the item page — the writer's own, or anyone's for an admin. Both fields empty deletes it. */
items.post('/items/:id/reviews/:reviewId', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getItem(c.env.DB, id))) return c.notFound();
  const found = await reviewFor(c, id);
  if (found === 'refused') return notYours(c, 'review');
  if (found === 'missing') return itemPage(c, id, c.get('i18n').t('reviews.err_gone'));
  const body = await c.req.parseBody();
  // line breaks as one character each, as the item form stores them; a review over its limit is refused as typed (§16 #123)
  const text = String(body['review'] ?? '').trim().replace(/\r\n?/g, '\n');
  const long = textProblem('review', 'review', text, MAX_REVIEW);
  if (long) {
    c.status(400);
    return itemPage(c, id, tooLongText(c.get('i18n'), long), undefined, { id: found.id, text });
  }
  await updateReview(c.env.DB, id, found.id, { rating: formRating(body['rating']), review: reviewText(text) }, viewerOf(c));
  return c.redirect(`/items/${id}#reviews`);
});

// ---------- quotes and highlights (§16 #77) ----------

/** What a quote form sent, tidied, or null without any text. */
const quoteFromForm = (body: Record<string, unknown>): QuoteDraft | null =>
  cleanQuote({ text: body['text'], page: body['where'], note: body['note'], shared: body['shared'] === '1' });

/** Adds the signed-in person's quote to a book. */
items.post('/items/:id/quotes', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  if (item.mediaType !== 'book') return c.text(c.get('i18n').t('itemquotes.err_books_only'), 400); // the page offers them for books only
  const draft = quoteFromForm(await c.req.parseBody());
  if (!draft) return c.redirect(`/items/${id}?quote=refused#quotes`);
  const added = await addQuote(c.env.DB, id, c.get('user').id, draft);
  // not added: the same text of theirs is on it already (nothing to say), or the book holds all it can
  if (!added && (await quoteCount(c.env.DB, id)) >= MAX_QUOTES_PER_ITEM) return c.redirect(`/items/${id}?quote=full#quotes`);
  return c.redirect(`/items/${id}#quotes`);
});

/** Edits a quote — the writer's own, or anyone's for an admin; the share checkbox is part of it. */
items.post('/items/:id/quotes/:quoteId', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getItem(c.env.DB, id))) return c.notFound();
  const quote = await getQuote(c.env.DB, id, Number(c.req.param('quoteId')));
  if (!quote) return c.redirect(`/items/${id}#quotes`);
  const viewer = viewerOf(c);
  if (!viewer.admin && quote.userId !== viewer.id) return notYours(c, 'quote');
  const draft = quoteFromForm(await c.req.parseBody());
  if (!draft) return c.redirect(`/items/${id}?quote=refused#quotes`);
  await updateQuote(c.env.DB, id, quote.id, draft, viewer);
  return c.redirect(`/items/${id}#quotes`);
});

items.post('/items/:id/quotes/:quoteId/delete', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getItem(c.env.DB, id))) return c.notFound();
  const quote = await getQuote(c.env.DB, id, Number(c.req.param('quoteId')));
  if (quote) {
    const viewer = viewerOf(c);
    if (!viewer.admin && quote.userId !== viewer.id) return notYours(c, 'quote');
    await deleteQuote(c.env.DB, id, quote.id, viewer);
  }
  return c.redirect(`/items/${id}#quotes`);
});

/** Deletes a review — the writer's own, or anyone's for an admin. */
items.post('/items/:id/reviews/:reviewId/delete', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getItem(c.env.DB, id))) return c.notFound();
  const found = await reviewFor(c, id);
  if (found === 'refused') return notYours(c, 'review');
  if (found !== 'missing') await deleteReview(c.env.DB, id, found.id, viewerOf(c));
  return c.redirect(`/items/${id}#reviews`);
});

/** Moves a review to another member — admins only, as a read. One review each: a member who has one must lose it first. */
items.post('/items/:id/reviews/:reviewId/move', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getItem(c.env.DB, id))) return c.notFound();
  const viewer = viewerOf(c);
  const { t } = c.get('i18n');
  if (!viewer.admin) return c.text(t('reviews.err_move_admin'), 403);
  const review = await getReview(c.env.DB, id, Number(c.req.param('reviewId')));
  const to = await moveTarget(c);
  if (!review || !to) return itemPage(c, id, t('reviews.err_move_who'));
  if (review.userId === to.id) return itemPage(c, id, t('reviews.err_move_same', { name: to.username }));
  if (!(await moveReview(c.env.DB, id, review.id, to.id, viewer))) {
    c.status(409);
    return itemPage(c, id, t('reviews.err_move_has', { name: to.username }));
  }
  return c.redirect(`/items/${id}#reviews`);
});

// ---------- plays (ARCH.md §16 #54) ----------

/**
 * The Plays section after a change, for htmx; without it, back to the item page. As readingResponse: the change is
 * already saved, so a failed read-back reloads the page rather than failing the request — a retry would log the play
 * twice.
 */
async function playsResponse(c: Context<AppEnv>, found: Item, error?: string, back?: unknown, why?: NowRefusal) {
  const id = found.id;
  if (!c.req.header('HX-Request')) return c.redirect(landing(id, back, why));
  let item: Item | null;
  let plays: Awaited<ReturnType<typeof playLog>>;
  let people: Person[];
  try {
    // the tally of who played and won as the item page asks for it — a board game's alone (§16 #108) — so the swap
    // and the page it lands in say the same: a game turned record keeps its seats in the database, and neither shows them
    [item, plays, people] = await Promise.all([getItem(c.env.DB, id), playLog(c.env.DB, id, RECENT_PLAYS, 0, hasPlayers(found.mediaType)), listPeople(c.env.DB)]);
  } catch {
    c.header('HX-Redirect', `/items/${id}`);
    return c.body(null, 200);
  }
  if (!item) return c.notFound();
  // in the member's language, as the page it lands in was (§16 #93)
  return partial(
    c,
    <PlaysSection item={item} count={plays.count} plays={plays.plays} tally={plays.tally} today={todayOf(c)} viewer={viewerOf(c)} people={people} error={error} />,
  );
}

/** "Played": a play of a board game or a record, today or on the date given, logged by the signed-in person. */
items.post('/items/:id/plays', async (c) => {
  const item = await getItem(c.env.DB, Number(c.req.param('id')));
  if (!item) return c.notFound();
  const i18n = c.get('i18n');
  if (!isPlayable(item.mediaType)) return c.text(i18n.t('plays.err_kind'), 400);
  const body = await c.req.parseBody({ all: true }); // "Who played?" ticks several boxes of one name (§16 #108)
  const playedOn = formDate(body['date']) ?? todayOf(c);
  const problem = playDateProblem(playedOn);
  if (problem) return playsResponse(c, item, refusalText(i18n, problem), body['back'], 'date');
  // who played is optional and a board game's only; the INSERT checks both again, and that each member is one
  const players = hasPlayers(item.mediaType) ? playersFromForm(body) : [];
  const logged = await logPlay(c.env.DB, item.id, playedOn, c.get('user').id, players);
  return playsResponse(c, item, logged ? undefined : i18n.t('plays.err_full'), body['back'], logged ? undefined : 'plays');
});

/** Every play of an item, a page at a time — where a play older than the item page lists can be removed. */
const PLAYS_PAGE = 100;
items.get('/items/:id/plays', async (c) => {
  const item = await getItem(c.env.DB, Number(c.req.param('id')));
  if (!item) return c.notFound();
  // held to what an item can hold (MAX_PLAYS_PER_ITEM / PLAYS_PAGE pages): a huge ?page= would bind an offset SQLite refuses
  const pageNum = Math.min(Math.max(1, Number.parseInt(c.req.query('page') ?? '1', 10) || 1), Math.ceil(MAX_PLAYS_PER_ITEM / PLAYS_PAGE) + 1);
  const [plays, people] = await Promise.all([playLog(c.env.DB, item.id, PLAYS_PAGE, (pageNum - 1) * PLAYS_PAGE), listPeople(c.env.DB)]);
  const pages = Math.max(1, Math.ceil(plays.count / PLAYS_PAGE));
  const { t, n } = c.get('i18n');
  return page(
    c,
    `${t('plays.title')} · ${item.title}`,
    <>
      <div class="page-head">
        <div>
          <h1>{t(item.mediaType === 'vinyl' ? 'plays.listening_log' : 'plays.play_log')}</h1>
          <span class="sub">
            <a href={`/items/${item.id}`}>{item.title}</a> · <Fill text={n('plays.count', plays.count, { count: '{count}' })} with={{ count: <span class="mono">{plays.count}</span> }} />
          </span>
        </div>
      </div>
      {plays.plays.length ? (
        <AllPlays item={item} plays={plays.plays} viewer={viewerOf(c)} people={people} page={pageNum} />
      ) : (
        <p class="muted">{t(plays.count ? 'plays.none_on_page' : 'plays.none')}</p>
      )}
      <Pagination page={Math.min(pageNum, pages)} pages={pages} makeHref={(p) => `/items/${item.id}/plays?page=${p}`} />
    </>,
  );
});

/** Where the plays page's forms come back to: that page, on the page of it they were sent from — nothing else. */
const playsBack = (back: unknown): string | null => (typeof back === 'string' && /^plays(\?page=\d{1,6})?$/.test(back) ? back : null);

/**
 * A play's players and winners (§16 #108): a page of its own, a plain form — every member, the guests, who won. Any
 * member may set them on any play: the log is the household's, and who sat down is not the logger's alone to know.
 * (Removing a play stays its logger's or an admin's.) Board games only: a record's play has no players.
 */
items.get('/items/:id/plays/:playId/players', async (c) => {
  const id = Number(c.req.param('id'));
  const [item, play, people] = await Promise.all([getItem(c.env.DB, id), getPlay(c.env.DB, id, Number(c.req.param('playId'))), listPeople(c.env.DB)]);
  if (!item || !play) return c.notFound();
  if (!hasPlayers(item.mediaType)) return c.text(c.get('i18n').t('plays.err_players_kind'), 400);
  const back = playsBack(c.req.query('back'));
  const when = ledgerDate(play.playedOn);
  const { t } = c.get('i18n');
  return page(
    c,
    `${t('plays.players')} · ${item.title}`,
    <>
      <div class="page-head">
        <div>
          <h1>{t('plays.who')}</h1>
          <span class="sub">
            <a href={`/items/${item.id}`}>{item.title}</a> ·{' '}
            <time class="mono" datetime={play.playedOn}>
              {when}
            </time>
          </span>
        </div>
      </div>
      <form method="post" action={`/items/${item.id}/plays/${play.id}/players`} class="panel form-card players-form">
        {back ? <input type="hidden" name="back" value={back} /> : null}
        <PlayersFields people={people} players={play.players} titled />
        <p class="muted form-note">{t('plays.players_help')}</p>
        <div class="form-actions">
          <button type="submit" class="btn">
            {t('plays.save_players')}
          </button>
          <a href={back ? `/items/${item.id}/${back}` : `/items/${item.id}#plays`}>{t('plays.cancel')}</a>
        </div>
      </form>
    </>,
  );
});

items.post('/items/:id/plays/:playId/players', async (c) => {
  const id = Number(c.req.param('id'));
  const [item, play] = await Promise.all([getItem(c.env.DB, id), getPlay(c.env.DB, id, Number(c.req.param('playId')))]);
  if (!item || !play) return c.notFound();
  if (!hasPlayers(item.mediaType)) return c.text(c.get('i18n').t('plays.err_players_kind'), 400);
  const body = await c.req.parseBody({ all: true });
  const former = play.players.filter((p) => p.userId === null && p.name === null).length;
  await setPlayPlayers(c.env.DB, item.id, play.id, playersFromForm(body, former));
  const back = playsBack(body['back']);
  return c.redirect(back ? `/items/${item.id}/${back}` : `/items/${item.id}#plays`);
});

/**
 * Removes a play — one the signed-in person logged, or any for an admin. From the plays page (`back`), the form posts
 * and returns there; from the item page, htmx swaps the section.
 */
items.post('/items/:id/plays/:playId/delete', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const viewer = viewerOf(c);
  const play = await getPlay(c.env.DB, id, Number(c.req.param('playId')));
  if (play && !viewer.admin && play.loggedBy !== viewer.id) {
    return c.text(c.get('i18n').t('plays.err_not_yours'), 403);
  }
  if (play) await deletePlay(c.env.DB, id, play.id, viewer);
  const back = playsBack(c.req.query('back'));
  if (back) return c.redirect(`/items/${id}/${back}`);
  return playsResponse(c, item);
});

/**
 * "Refresh from Discogs" (§16 #55): one Discogs request per click — the release by its stored id, else a barcode
 * search — then the blanks it can fill, written only if nothing changed meanwhile. It never overwrites a value:
 * fillPressing() says exactly which fields it may write. With htmx it answers 200 whatever the result — htmx swaps
 * nothing on an error status — with the pressing section's content, what else a fill changes (the rest of the details,
 * published, publisher, length) out of band, and the result's fixed sentence into the section's live region: no read
 * beyond the record's own, since a fill's values are what it wrote — except after losing the race ("changed"), the
 * rare path, which reads the record again to show the edit that won. Without htmx, a redirect back to the section.
 */
items.post('/items/:id/discogs', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  if (!isRecord(item.mediaType)) return c.text(c.get('i18n').t('refresh.err_records'), 400);
  const htmx = !!c.req.header('HX-Request');
  const answer = (code: string, fill?: Filled, byBarcode = false, current: Item = item) => {
    if (!htmx) {
      const f = fill ? `&f=${fill.filled.join(',')}` : '';
      return c.redirect(`/items/${id}?discogs=${code}${f}${byBarcode ? '&via=barcode' : ''}#pressing`);
    }
    const shown = fill ? { ...item, details: fill.details, publisher: fill.publisher, published: fill.published, length: fill.length } : current;
    const details = parseDetails(shown.details);
    return partial(
      c,
      <>
        <PressingSwap details={details} />
        <FilledProps item={shown} oob />
        <output id="discogs-status" hx-swap-oob="innerHTML">
          {discogsSentence(c.get('i18n'), code, fill?.filled ?? [], byBarcode, details)}
        </output>
      </>,
    );
  };
  if (!c.env.DISCOGS_TOKEN) return answer('notoken');
  const releaseId = releaseIdOf(parseDetails(item.details));
  const barcode = recordBarcode(item);
  if (!releaseId && !barcode) return answer('nosource');
  const found = await discogsPressing(c.env, releaseId ? { releaseId } : { barcode: barcode! });
  if (!found.ok) return answer(found.failure);
  const byBarcode = found.via === 'barcode';
  const fill = fillPressing(item, found.pressing, 'gaps');
  if (!fill.filled.length) return answer('nothing', undefined, byBarcode);
  if (!(await applyPressingFill(c.env.DB, id, item, fill, writerOf(c)))) {
    // someone saved it meanwhile: in place, show what they saved (one more read, on this rare path only)
    const now = htmx ? await getItem(c.env.DB, id) : item;
    return now ? answer('changed', undefined, false, now) : c.notFound();
  }
  return answer('filled', fill, byBarcode);
});

// ---------- want lists and purchase links (ARCH.md §16 #53) ----------

/**
 * Puts the item on the signed-in member's own want list, or takes it off — `want` says which, so a double submit
 * can't flip it back. Nobody changes anyone else's list: there is no member in the request to name. htmx swaps the
 * bar; otherwise back to the item page.
 */
items.post('/items/:id/want', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const user = c.get('user');
  const body = await c.req.parseBody();
  await setWant(c.env.DB, id, user.id, body['want'] === '1');
  // "Take off my list" on the want-list page goes back there
  if (!c.req.header('HX-Request')) return c.redirect(body['back'] === 'wants' ? '/wants' : `/items/${id}`);
  // saved already: a failed read-back reloads the page rather than failing the request (§16 #39)
  try {
    const { wanters } = await wantsAndLinks(c.env.DB, id);
    return partial(c, <WantBar item={item} wanters={wanters} viewer={{ id: user.id }} />);
  } catch {
    c.header('HX-Redirect', `/items/${id}`);
    return c.body(null, 200);
  }
});

/** The Where to buy section after a change, for htmx; the item page otherwise — with the reason when a link was refused. */
async function linksResponse(c: Context<AppEnv>, id: number, refused?: { error: string; label: string; url: string }) {
  if (!c.req.header('HX-Request')) {
    if (!refused) return c.redirect(`/items/${id}#buy`);
    c.status(400);
    return itemPage(c, id, undefined, refused);
  }
  try {
    const { links } = await wantsAndLinks(c.env.DB, id);
    // a refusal answers 200: htmx swaps nothing on a 4xx by default, and the section must show why
    return partial(c, <BuySection itemId={id} links={links} error={refused?.error} label={refused?.label} url={refused?.url} />);
  } catch {
    c.header('HX-Redirect', `/items/${id}`);
    return c.body(null, 200);
  }
}

/** Adds a pasted purchase link — the item's, so any member may. Only an absolute http(s) address is taken. */
items.post('/items/:id/links', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getItem(c.env.DB, id))) return c.notFound();
  const body = await c.req.parseBody();
  const label = typeof body['label'] === 'string' ? body['label'] : '';
  const url = typeof body['url'] === 'string' ? body['url'] : '';
  const i18n = c.get('i18n');
  const link = checkPurchaseLink(label, url);
  if (typeof link === 'string') return linksResponse(c, id, { error: refusalText(i18n, link), label, url });
  const added = await addPurchaseLink(c.env.DB, id, link);
  if (added === 'missing') return c.notFound();
  if (added === 'duplicate') return linksResponse(c, id, { error: i18n.t('buylinks.err_duplicate'), label, url });
  if (added === 'full') return linksResponse(c, id, { error: i18n.t('buylinks.err_full', { max: MAX_LINKS_PER_ITEM }), label, url });
  return linksResponse(c, id);
});

/** Removes a purchase link — any member may. */
items.post('/items/:id/links/:linkId/delete', async (c) => {
  const id = Number(c.req.param('id'));
  if (!(await getItem(c.env.DB, id))) return c.notFound();
  const linkId = Number(c.req.param('linkId'));
  if (Number.isSafeInteger(linkId)) await deletePurchaseLink(c.env.DB, id, linkId);
  return linksResponse(c, id);
});

/**
 * "Refresh from BGG" (§16 #60): one BGG request per click — the game by its stored bgg_id — then the blanks it can
 * fill, written only if nothing changed meanwhile. It never overwrites a value: fillGame() says exactly which fields it
 * may write. Never called on a page load. With htmx it answers 200 whatever the result — htmx swaps nothing on an
 * error status — with the details list, the length out of band, and the result's fixed sentence into the section's
 * live region: no read beyond the game's own, since a fill's values are what it wrote — except after losing the race
 * ("changed"), the rare path, which reads the game again to show the edit that won. Without htmx, a redirect back to
 * the details section.
 */
items.post('/items/:id/bgg', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  if (item.mediaType !== 'boardgame') return c.text(c.get('i18n').t('refresh.err_games'), 400);
  const htmx = !!c.req.header('HX-Request');
  const answer = (code: string, fill?: GameFill, current: Item = item) => {
    if (!htmx) return c.redirect(`/items/${id}?bgg=${code}${fill ? `&f=${fill.filled.join(',')}` : ''}#details`);
    const shown = fill ? { ...item, details: fill.details, length: fill.length } : current;
    return partial(
      c,
      <>
        <GameDetailsList details={parseDetails(shown.details)} />
        <FilledProps item={shown} oob />
        <output id="bgg-status" hx-swap-oob="innerHTML">
          {bggSentence(c.get('i18n'), code, fill?.filled ?? [])}
        </output>
      </>,
    );
  };
  if (!c.env.BGG_TOKEN) return answer('notoken');
  const bggId = bggIdOf(parseDetails(item.details));
  if (!bggId) return answer('noid');
  const found = await bggRefresh(c.env, bggId);
  if (!found.ok) return answer(found.failure);
  const fill = fillGame(item, found.game);
  if (!fill.filled.length) return answer('nothing');
  if (!(await applyGameFill(c.env.DB, id, item, fill, writerOf(c)))) {
    // someone saved it meanwhile: in place, show what they saved (one more read, on this rare path only)
    const now = htmx ? await getItem(c.env.DB, id) : item;
    return now ? answer('changed', undefined, now) : c.notFound();
  }
  return answer('filled', fill);
});

items.post('/items/:id/mark-owned', async (c) => {
  const id = Number(c.req.param('id'));
  const { t } = c.get('i18n');
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  if (item.copies === 0 && !(await markOwnedUnlessBorrowed(c.env.DB, id, writerOf(c)))) {
    // borrowed from someone (§16 #82): theirs until it is marked returned — the button stays, and says why
    const lender = await openBorrowLender(c.env.DB, id);
    return partial(
      c,
      <>
        <MarkOwnedButton id={id} />{' '}
        <small class="error" role="alert">
          {lender === null ? t('borrowfrom.err_mark_someone') : t('borrowfrom.err_mark', { lender })}
        </small>
      </>,
    );
  }
  return partial(c, <MarkNotOwnedButton id={id} />);
});

items.post('/items/:id/mark-not-owned', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  // Only the single copy the toggle knows how to restore. A real count (2+) is
  // left alone even for a hand-rolled POST — zeroing it would silently discard a
  // number that round-trips through /export.csv.
  if (item.copies > 1) return partial(c, <CopiesPill copies={item.copies} />);
  if (item.copies === 1 && !(await markNotOwnedUnlessLent(c.env.DB, id, writerOf(c)))) {
    // the copy is out on loan — still ours until it is back (§16 #13) — or the count changed since the page was drawn
    const now = await getItem(c.env.DB, id);
    if (!now) return c.notFound();
    if (now.copies > 1) return partial(c, <CopiesPill copies={now.copies} />);
    if (now.copies === 1) {
      const { t } = c.get('i18n');
      const [loan] = await activeLoansForItem(c.env.DB, id);
      return partial(
        c,
        <>
          <MarkNotOwnedButton id={id} />{' '}
          <small class="error" role="alert">
            {loan ? t('lentbefore.err_out_to', { borrower: loan.borrower }) : t('lentbefore.err_out')}
          </small>
        </>,
      );
    }
  }
  return partial(c, <MarkOwnedButton id={id} />);
});

items.post('/items/:id', async (c) => {
  const id = Number(c.req.param('id'));
  const existing = await getItem(c.env.DB, id);
  if (!existing) return c.notFound();
  const i18n = c.get('i18n');
  const { t } = i18n;
  const body = await c.req.parseBody();
  const parsed = parseItemForm(i18n, body);
  if (!parsed) return c.text(t('problem.title_shelf'), 400);
  const [{ library: lib, settings, customFields }, log, people] = await Promise.all([
    getLibraryAndSettings(c.env.DB, parsed.values.libraryId), // the shelf, the household's currency (§16 #61) and its custom fields (§16 #95), one call
    readingLog(c.env.DB, id),
    listPeople(c.env.DB),
  ]);
  if (!lib) return c.text(t('problem.no_shelf'), 400);
  const price = formPrice(i18n, body, settings.currency, existing);
  if (price.values) Object.assign(parsed.values, price.values);
  // the custom fields' values, each read by its kind; a form that carried none leaves the item's as they are
  const custom = formCustom(i18n, body, customFields);
  if (custom.values) parsed.values.custom = JSON.stringify(custom.values);
  const user = c.get('user');
  // the form's reading, rating and review are the editor's own (§16 #43)
  const mine = personalItem(existing, log, user.id);
  const locked = rereadLocked(mine);
  const sent = readFields(parsed.values);
  const unchanged =
    sent.status === mine.status && sent.beganOn === (mine.beganOn || null) && sent.completedOn === (mine.completedOn || null);
  const photoProblem = await photoProblemOf(i18n, parsed);
  const refused = async (problem: string) => {
    const [libs, names] = await Promise.all([listLibraries(c.env.DB), seriesNames(c.env.DB)]);
    c.status(400);
    return page(
      c,
      `${t('item.edit')} · ${existing.title}`,
      <>
        <div class="page-head">
          <div>
            <h1>{t('itemform.edit_title')}</h1>
            <span class="sub mono">
              {accNo(existing.id)} · <a href={`/items/${existing.id}`}>{existing.title}</a>
            </span>
          </div>
        </div>
        <ItemForm
          libraries={libs}
          action={`/items/${id}`}
          submitLabel={t('itemform.save')}
          cancelHref={`/items/${id}`}
          item={formItem(mine, locked ? { ...parsed.values, status: mine.status, beganOn: mine.beganOn, completedOn: mine.completedOn } : parsed.values)}
          tags={parsed.tags}
          coverUrl={parsed.coverUrl}
          removeCover={parsed.removeCover}
          error={problem}
          errorField={textErrorField(problem, parsed)}
          coverError={problem === parsed.coverProblem}
          photoError={problem === photoProblem}
          editions={parsed.editions}
          perMember={people.length > 1}
          series={parsed.seriesSent}
          seriesNames={names}
          money={priceField(c, settings.currency, price)}
          customFields={customFields}
          custom={custom.shown}
          customErrorField={problem === custom.problem ? custom.problemField : null}
        />
      </>,
      libs, // nothing was written: the sidebar's list too (§16 #68)
    );
  };
  const problem = formProblem(
    locked
      ? 'status' in body && !unchanged
        ? t('problem.rereading')
        : null
      : formReadProblem(i18n, mine, sent),
    parsed,
    photoProblem,
  ) ?? price.problem ?? custom.problem;
  if (problem) return refused(problem);

  // a form without a language of ours keeps the item's own (§16 #76): never a NULL written over a code
  parsed.values.language ??= existing.language ?? settings.language;
  let coverKey = existing.coverKey;
  if (parsed.removeCover) coverKey = null;
  // a photo on the form takes the place of a URL beside it — it's the one the person just took, and the URL isn't
  // fetched (§16 #73)
  if (parsed.photo) coverKey = (await storeUploadedCover(c.env.COVERS, parsed.photo)) ?? coverKey;
  else if (parsed.coverUrl) coverKey = (await storeCover(c.env.COVERS, parsed.coverUrl, { local: isLocalInstance(c.req.url) })) ?? coverKey;

  let saved: boolean;
  try {
    saved = await updateItemWithTags(
      c.env.DB,
      id,
      { ...parsed.values, coverKey },
      parsed.tags,
      locked ? undefined : { ...sent, clearReads: existing.mediaType !== 'book' },
      user.id,
      { rating: parsed.values.rating ?? null, review: reviewText(parsed.values.review) },
      // a form without the series fields (one opened before they existed) leaves the series as it is
      'seriesName' in body || 'seriesNumber' in body ? parsed.series : undefined,
      // likewise "also held as": a form without its lines leaves them as they are (§16 #75)
      'edition-0-isbn' in body ? parsed.editions : undefined,
      writerOf(c), // for the item's history (§16 #84)
    );
  } catch (err) {
    if (coverKey !== existing.coverKey) c.executionCtx.waitUntil(deleteCover(c.env.COVERS, coverKey)); // the new one: unused
    throw err;
  }
  if (!saved) {
    // the count was refused in the statement, and nothing of the form was saved: a copy can't be counted as yours while
    // a borrow is open (§16 #82), nor can copies go below what is out on loan (§16 #13) — say which held it
    if (coverKey !== existing.coverKey) c.executionCtx.waitUntil(deleteCover(c.env.COVERS, coverKey)); // the new one: unused
    const lender = (parsed.values.copies ?? 1) > 0 ? await openBorrowLender(c.env.DB, id) : null;
    const out = (await activeLoansForItem(c.env.DB, id)).length;
    return refused(
      lender
        ? t('borrowfrom.err_count', { lender })
        : i18n.n('lentbefore.err_count', out),
    );
  }
  // Only now is the old cover unreferenced. Deleted before the save, as it was, a failed save left the item
  // pointing at a cover that was gone.
  if (coverKey !== existing.coverKey) c.executionCtx.waitUntil(deleteCover(c.env.COVERS, existing.coverKey));
  return c.redirect(`/items/${id}`);
});

/**
 * A cover from the phone's camera, or a file (§16 #73): any member, as any catalog edit is. The browser resized it;
 * here it is only sniffed and stored, and the item pointed at it, the old object deleted once nothing points at it. A
 * file that isn't a raster image, or is empty or past the size limit, is refused back to the page with the reason.
 * `action=remove` clears the cover instead.
 */
items.post('/items/:id/cover', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const body = await c.req.parseBody();
  if (body['action'] === 'remove') {
    const was = await setCover(c.env.DB, id, null, writerOf(c));
    c.executionCtx.waitUntil(deleteCover(c.env.COVERS, was?.before));
    return c.redirect(`/items/${id}`);
  }
  const photo = body['photo'] instanceof File && body['photo'].size > 0 ? body['photo'] : null;
  const key = await storeUploadedCover(c.env.COVERS, photo);
  if (!key) return c.redirect(`/items/${id}?cover=refused`);
  const was = await setCover(c.env.DB, id, key, writerOf(c));
  if (!was) {
    c.executionCtx.waitUntil(deleteCover(c.env.COVERS, key)); // the item went while the photo was stored
    return c.notFound();
  }
  if (was.before !== key) c.executionCtx.waitUntil(deleteCover(c.env.COVERS, was.before));
  return c.redirect(`/items/${id}`);
});

/** Deletes an item into the trash (§16 #74): its cover's object stays until the trash row is purged. */
items.post('/items/:id/delete', async (c) => {
  const id = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, id);
  if (!item) return c.notFound();
  const user = c.get('user');
  const expired = await deleteItem(c.env.DB, id, { id: user.id, sessionKey: user.sessionKey });
  c.executionCtx.waitUntil(Promise.all(expired.map((k) => deleteCover(c.env.COVERS, k)))); // purged rows' covers, not this one's
  return c.redirect(`/libraries/${item.libraryId}`);
});

export default items;
