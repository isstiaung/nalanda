// Credit owed to a metadata provider, shown beside what it supplied: BoardGameGeek's (ARCH.md §16 #44), Discogs'
// (§16 #63, below) and, for books, Google Books' and Open Library's (§16 #134, at the end).
//
// BoardGameGeek's XML API terms: "We require that you include the 'Powered by BGG' logo (linked back to
// BoardGameGeek) in public-facing uses of the our XML API", displayed "at a size such that the text is easily
// legible" (boardgamegeek.com/wiki/page/XML_API_Terms_of_Use). The two files in public/bgg/ are BGG's own, unmodified
// (THIRD-PARTY.md): the colour logo for light pages and the reversed one, with white lettering, for the dark theme.
import type { FC } from 'hono/jsx';
import type { MediaType } from '../db/schema';
import { isRecord } from '../lib/condition';
import { isBlank, releaseIdOf } from '../lib/pressing';
import { GOOGLE_VOLUME_ID } from '../metadata/googlebooks';
import { useI18n } from './i18n';

/** Only board games come from BoardGameGeek. */
export const fromBgg = (item: { mediaType: MediaType }) => item.mediaType === 'boardgame';

/**
 * The logo, linking to BoardGameGeek. `noreferrer`: on a share page the address is the share's token, and a click
 * through to BGG shouldn't carry it — the app's referrer policy already strips it to the origin; this sends nothing.
 */
export const BggCredit: FC = () => (
  <a href="https://boardgamegeek.com/" class="bgg-credit" rel="noreferrer" title={useI18n().t('credit.bgg')}>
    <picture>
      <source srcset="/bgg/powered-by-bgg-reversed-rgb.svg" media="(prefers-color-scheme: dark)" />
      <img src="/bgg/powered-by-bgg-rgb.svg" alt="Powered by BGG" width="144" height="32" />
    </picture>
  </a>
);

/** The logo as a block of its own, below the data it credits. */
export const BggAttribution: FC = () => (
  <p class="bgg-attribution">
    <BggCredit />
  </p>
);

// ---------- Discogs (ARCH.md §16 #63) ----------
//
// Discogs' API Terms of Use (support.discogs.com/hc/en-us/articles/360009334593, "Last Updated: May 27th, 2025"):
// "You must display the following notice directly next to any data You use from the Discogs API: “Data provided by
// Discogs.” The notice must include a hyperlink to the discogs.com page that includes the data. The link back must
// not use any mechanism that prevents passing along search engine ranking credit to that page, such as 'nofollow'."
// And "prominently on Your application and any other public-facing use", the notice below, word for word. Text only:
// the terms ask for no logo, and Discogs' Application Name and Description Policy keeps its mark from being the most
// prominent thing on a page.

/** The notice the terms ask for, word for word. */
export const DISCOGS_NOTICE =
  'This application uses Discogs’ API but is not affiliated with, sponsored or endorsed by Discogs. ‘Discogs’ is a trademark of Zink Media, LLC.';

/** What Discogs fills in a record's details (§16 #55), beside the release id: what the credit is for. */
const FROM_DISCOGS = ['label', 'catno', 'country', 'year', 'format', 'genres', 'tracklist'] as const;

/** A release's page on discogs.com — only digits in its path — or discogs.com itself when there's no usable id. */
export const discogsUrl = (id: number | null | undefined): string =>
  typeof id === 'number' && Number.isSafeInteger(id) && id > 0 ? `https://www.discogs.com/release/${id}` : 'https://www.discogs.com/';

/**
 * Where a record's Discogs credit links, or null when it owes none. The rule: a record (`vinyl`, `music`) whose
 * details hold a Discogs release id and at least one field Discogs fills. The id is the provenance — every path that
 * writes Discogs' data writes the release id with it (an add from a result, "Refresh from Discogs"), and a record
 * typed in by hand has none — so a manual entry, even one with a label typed in, is never credited to Discogs. The
 * link is the release's page, built from the id only once it is a positive whole number (`releaseIdOf()`), never
 * from text; an id that isn't one (typed by hand, or sent by a connection) links to discogs.com instead.
 */
export function discogsLink(item: { mediaType: MediaType; details: Record<string, unknown> }): string | null {
  const { details } = item;
  if (!isRecord(item.mediaType) || isBlank(details['discogs_id'])) return null;
  if (!FROM_DISCOGS.some((k) => !isBlank(details[k]))) return null;
  return discogsUrl(releaseIdOf(details));
}

/**
 * "Data provided by Discogs.", linked to the page the data is on. No `nofollow`, which the terms forbid, and no new
 * tab. `noreferrer`, as BGG's link has: on a share page the address is the share's token, and a click through to
 * Discogs shouldn't carry it; it has nothing to do with ranking credit. The hidden words, after the terms' own, tell
 * a screen reader where the link goes, and those are in the page's language; the terms' words, here and in the notice
 * and BGG's logo above, are the same in every one (§16 #93).
 */
export const DiscogsCredit: FC<{ href: string }> = ({ href }) => (
  <a href={href} class="discogs-credit" rel="noreferrer">
    Data provided by Discogs.
    <span class="sr-only"> {useI18n().t(href === discogsUrl(null) ? 'credit.discogs_home' : 'credit.discogs_release')}</span>
  </a>
);

/** The terms' notice, in small print. */
export const DiscogsNotice: FC = () => <p class="discogs-notice">{DISCOGS_NOTICE}</p>;

/** The credit and the notice, as a block right below the pressing they credit. */
export const DiscogsAttribution: FC<{ href: string }> = ({ href }) => (
  <div class="discogs-attribution">
    <p>
      <DiscogsCredit href={href} />
    </p>
    <DiscogsNotice />
  </div>
);

// ---------- Google Books and Open Library (ARCH.md §16 #134) ----------
//
// Google Books' branding guidelines (developers.google.com/books/branding, read 2026-12-24): "Whenever you display
// such information, you must include attribution to Google and link prominently to Google Books features." "When
// rendering one or more book results from the Google Books API Family, the 'powered by Google' logo must appear
// adjacent to these results." "Every book result displayed in your application must have a prominent link to either
// (1) a page on your site featuring Google Preview capabilities, or (2) the Google Books page for that book." And:
// "The Google logo may never appear next to or on the same page with the logos of competing web or other search
// services", so the logo goes only beside the Add page's book results, where no other provider's logo is; a saved
// book's page and a share page credit Google Books in words. public/google/poweredby.png is Google's own file,
// unmodified (THIRD-PARTY.md).
//
// Open Library asks for nothing — "a courtesy link back to Open Library is appreciated" (openlibrary.org/developers/api)
// — and gets the link in the same line.

const HOMES = { google: 'https://books.google.com/', openLibrary: 'https://openlibrary.org/' } as const;
const ISBN = /^(?:\d{9}[\dX]|\d{13})$/;

export type BookCreditLinks = { google: string; openLibrary: string };

/** Both sources' front pages: what a page listing several books links to. */
export const BOOK_SOURCES: BookCreditLinks = HOMES;

/** The Google Books volume a book's details name, if any: `google_books_id`, written with Google's data (the mapper). */
export const googleBooksId = (details: Record<string, unknown>): string | null => {
  const v = details['google_books_id'];
  return typeof v === 'string' && GOOGLE_VOLUME_ID.test(v) ? v : null;
};

/**
 * Where a book's credit links, or null when it owes none. A book added since #134 carries Google's volume id whenever
 * Google answered for it. One added before recorded nothing of where its cover or description came from, so every
 * book that has either is credited: more credit than is owed, never less. The Google link is the volume's page by its
 * id; without one, the book's page by ISBN, and without that a Google Books search for its title. `isbn` is passed
 * only by signed-in pages: a share page publishes no ISBN (ARCH.md §9), so there the link is built from the id or the
 * title, both of which the page already shows.
 */
export function bookCredit(
  item: { mediaType: MediaType; title: string; description?: string | null; coverKey?: string | null },
  details: Record<string, unknown>,
  isbn?: string | null,
): BookCreditLinks | null {
  if (item.mediaType !== 'book') return null;
  const id = googleBooksId(details);
  if (!id && !item.description?.trim() && !item.coverKey) return null;
  const digits = (isbn ?? '').replace(/[\s-]/g, '').toUpperCase();
  const known = ISBN.test(digits) ? digits : null;
  return {
    google: id
      ? `https://books.google.com/books?id=${id}`
      : known
        ? `https://books.google.com/books?vid=ISBN${known}`
        : `https://books.google.com/books?q=${encodeURIComponent(item.title)}`,
    openLibrary: known ? `https://openlibrary.org/isbn/${known}` : HOMES.openLibrary,
  };
}

/**
 * "Book details: Open Library · Google Books", each name a link. `noreferrer`, as the other credits have: on a share
 * page the address is the share's token. The two names are the same in every language; the label is the page's.
 */
export const BookCredit: FC<{ credit: BookCreditLinks }> = ({ credit }) => (
  <p class="book-credit">
    {useI18n().t('credit.book_details')}{' '}
    <a href={credit.openLibrary} rel="noreferrer">
      Open Library
    </a>
    {' · '}
    <a href={credit.google} rel="noreferrer">
      Google Books
    </a>
  </p>
);

/** Google's "powered by Google" logo, linked to Google Books: beside the Add page's book results. */
export const GoogleBooksAttribution: FC = () => (
  <p class="google-attribution">
    <a href={HOMES.google} class="google-credit" rel="noreferrer" title={useI18n().t('credit.google')}>
      <img src="/google/poweredby.png" alt="Powered by Google" width="62" height="30" />
    </a>
  </p>
);

/** A search result's own link to its Google Books page, or null for a result Google had no part in. */
export function googleResultLink(candidate: { provider: string; title: string; details: Record<string, unknown>; isbn13?: string; isbn10Upc?: string }): string | null {
  if (!candidate.provider.split('+').includes('googlebooks')) return null;
  const id = googleBooksId(candidate.details);
  if (id) return `https://books.google.com/books?id=${id}`;
  return bookCredit({ mediaType: 'book', title: candidate.title, coverKey: 'x' }, {}, candidate.isbn13 ?? candidate.isbn10Upc)!.google;
}
