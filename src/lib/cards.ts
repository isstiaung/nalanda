// What a printed catalogue card carries (ARCH.md §16 #110), and a sheet of bookplates' few choices. A card is paper:
// it gets left in the book, and the book gets lent — so toCatalogueCard() is a whitelist, as toPublicItem() is for
// a share page. It names what the catalogue says the thing *is* (number, title, makers, imprint, ISBN, form,
// series, tags), which shelf it lives on, and — the one private field, allowed because the page that prints it is
// the household's own, behind a session — where it is kept. Never notes, a price, a record's condition, a loan or a
// borrower, a read, a rating or a review, the copy count, or who added it: a new field joins here only on purpose.
import type { Item, MediaType } from '../db/schema';
import { formatLabel, formatsOf } from './formats';
import { formatSeriesNumber } from './series';

export type CatalogueCard = {
  id: number;
  mediaType: MediaType;
  title: string;
  creators: string | null;
  publisher: string | null;
  year: string | null;
  /** The ISBN-13, or whatever other number the item was catalogued by (an ISBN-10, a record's barcode). */
  isbn: string | null;
  barcode: string | null;
  formats: string[];
  series: { name: string; number: string | null } | null;
  tags: string[];
  shelf: string | null;
  location: string | null;
};

/** The first four-digit year in a fuzzy published string, else the string itself when it is short. */
function yearOf(published: string | null): string | null {
  if (!published) return null;
  const year = /\d{4}/.exec(published)?.[0];
  return year ?? (published.length <= 20 ? published : null);
}

export function toCatalogueCard(
  item: Item,
  about: { shelf?: string | null; series?: { name: string } | null; tags?: string[] } = {},
): CatalogueCard {
  return {
    id: item.id,
    mediaType: item.mediaType,
    title: item.title,
    creators: item.creators || null,
    publisher: item.publisher || null,
    year: yearOf(item.published),
    isbn: item.isbn13 || null,
    barcode: item.isbn10Upc || null,
    formats: formatsOf(item).map(formatLabel),
    series: about.series ? { name: about.series.name, number: item.seriesNumber !== null ? formatSeriesNumber(item.seriesNumber) : null } : null,
    tags: about.tags ?? [],
    shelf: about.shelf ?? null,
    location: item.location || null,
  };
}

/** How many bookplates a sheet may hold: two or three across, on A4 or Letter. */
export const PLATES_PER_SHEET = [4, 6, 9, 12] as const;
export type PlatesPerSheet = (typeof PLATES_PER_SHEET)[number];
export const DEFAULT_PLATES: PlatesPerSheet = 6;
export const MAX_PLATE_TEXT = 60;

export const platesPerSheet = (raw: string | undefined | null): PlatesPerSheet =>
  PLATES_PER_SHEET.find((n) => String(n) === raw) ?? DEFAULT_PLATES;

/**
 * The one line typed onto a plate: a single line of text, trimmed and cut to length — shown, escaped by the
 * renderer, and never stored. Control characters (a pasted newline, a tab) become spaces. Undefined when the address
 * says nothing, so the page falls back to the household's name; '' when it was cleared on purpose.
 */
export function plateText(raw: string | undefined | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  // a control character or a line or paragraph separator is a space: one line, whatever was pasted
  const isBreak = (ch: string) => {
    const code = ch.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f || code === 0x2028 || code === 0x2029;
  };
  const line = [...raw]
    .map((ch) => (isBreak(ch) ? ' ' : ch))
    .join('')
    .split(/ +/)
    .join(' ')
    .trim();
  return [...line].slice(0, MAX_PLATE_TEXT).join('');
}
