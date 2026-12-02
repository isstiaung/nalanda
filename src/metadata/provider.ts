import type { MediaType } from '../db/schema';
import { fitItemText, fitText, ITEM_TEXT_LIMITS } from '../lib/limits';
import { MAX_TITLE_PARSED, type SeriesDraft } from '../lib/series';

/** A normalized lookup result, ready to prefill the add-item confirm form. */
export type Candidate = {
  mediaType: MediaType;
  title: string;
  creators?: string;
  publisher?: string;
  published?: string;
  description?: string;
  length?: number; // pages / play-minutes / tracks (by media type)
  isbn13?: string;
  isbn10Upc?: string;
  coverUrl?: string; // provider-hosted; fetched into R2 only on save
  workKey?: string; // Open Library work record (/works/OL…W) — where its description lives
  // Its series and number (§16 #52) — Open Library's search index knows it for many books, Google Books never names one
  series?: SeriesDraft;
  // the form it comes in, when the provider says (§16 #75): codes from src/lib/formats.ts
  formats?: string[];
  // its language (§16 #76), ISO 639-1, when the provider says
  language?: string;
  details: Record<string, unknown>;
  provider: string;
};

/** How many results one page of a name search shows; "More results" asks for the next page. */
export const PAGE_SIZE = 8;

/** One page of a name search: its results, best match first, and whether the provider has more after them. */
export type SearchPage = { candidates: Candidate[]; more: boolean };

export interface MetadataProvider {
  id: string;
  mediaTypes: MediaType[];
  /** Resolve a scanned barcode; null when the provider has no barcode support or no hit. */
  lookupByBarcode(code: string): Promise<Candidate | null>;
  search(query: string): Promise<Candidate[]>;
}

export type LookupResult = {
  candidates: Candidate[];
  /** A name search with more results after these: the page offers "More results". */
  more?: boolean;
  /** Human-readable hints, e.g. "Set DISCOGS_TOKEN to enable vinyl lookups." */
  notices: string[];
};

/** Lowercased, unaccented, punctuation-free — for comparing titles across providers. */
export function normTitle(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when titles are the same book modulo case/punctuation/subtitle. */
export function titlesMatch(a: string, b: string): boolean {
  const na = normTitle(a);
  const nb = normTitle(b);
  if (na.length < 3 || nb.length < 3) return false;
  return na === nb || na.startsWith(nb) || nb.startsWith(na);
}

/**
 * What to ask a provider for. Search indexes are literal: a series suffix ("(Sprawl, #1)"), an
 * issue number, a bracketed note or an ampersand finds nothing, even when the book is right there.
 * Matching still compares the item's real title — this only shapes the query.
 */
export function searchableTitle(title: string): string {
  const cleaned = title
    // as much of it as any real title has: the pattern below starts over at every space and every opening bracket
    .slice(0, MAX_TITLE_PARSED)
    .replace(/\s*[([{][^)\]}]*[)\]}]\s*/g, ' ')
    .split(':')[0]!
    .replace(/&/g, ' and ')
    .replace(/#\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length >= 3 ? cleaned : title;
}

/**
 * Same-creator check for title matching: the subject's first creator's surname must
 * appear in the candidate's creators. Different books share titles constantly —
 * a title match with the wrong author is a wrong cover.
 */
const GENERATIONAL = new Set(['jr', 'jnr', 'sr', 'snr', 'ii', 'iii', 'iv']);

export function creatorsMatch(subject: string | null | undefined, candidate: string | null | undefined): boolean {
  if (!subject) return true; // nothing to check against — accept the title match
  if (!candidate) return false; // subject names an author, candidate doesn't — too risky
  // "Kurt Vonnegut Jr." must still match a record crediting "Kurt Vonnegut": a generational
  // suffix is not a surname, and taking it as one rejects every correct record.
  const parts = normTitle(subject.split(',')[0] ?? '')
    .split(' ')
    .filter((part) => !GENERATIONAL.has(part));
  const surname = parts.pop();
  if (!surname || surname.length < 2) return true;
  return normTitle(candidate).includes(surname);
}

/** Shortest blurb worth keeping: below this it's a stub like "First published 1944." */
const MIN_DESCRIPTION = 40;

/**
 * Markdown's `[text](address)` → text. In two steps, so neither reads to the end of the text again and again: the
 * whole text up to its last ")" in one match — past it no link can close, and `\([^)]+\)` would look for one from
 * every "](" — and inside that, the links, their text stopping at any bracket.
 */
const INLINE_LINKS = /^[\s\S]*\)/;
const unlinked = (upToLastClose: string): string => upToLastClose.replace(/\[([^[\]]+)\]\([^)]+\)/g, '$1');

/**
 * Provider blurbs arrive as markdown (Open Library) or HTML (Google Books), and item pages render
 * plain text — raw asterisks and <p> tags would show literally. Returns null for a stub. Fitted to what a description
 * takes (§16 #123): a provider's text is shortened at a sentence, never refused — nobody here typed it, and an add
 * must not fail on it.
 */
export function cleanDescription(raw: string | null | undefined): string | null {
  const text = tidyDescription(raw);
  return text === null ? null : fitText(text, ITEM_TEXT_LIMITS.description);
}

/**
 * cleanDescription's tidying alone — HTML and markdown out, a stub null — with the text kept whole, however long. For
 * a description a member's own file carries (a Calibre catalogue's `comments`, §16 #124): an import measures it as it
 * would be stored and leaves an over-long row out, never shortening what the household kept (§16 #123).
 */
export function tidyDescription(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // A provider's text is anyone's to write (Open Library is edited by the public), and it has no length of its own:
  // every pattern here stops at the next opener as well as at its closer — `<[^<>]+>`, never `<[^>]+>` — so none reads
  // to the end of the text from each of ten thousand "<" or "[" that nothing closes.
  const text = raw
    .replace(/\r/g, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^<>]+>/g, '')
    // Blockquoted excerpts ("> One of my favourite novels…") would render as a literal >. Stripped before
    // entities are decoded: a markdown quote marker is a literal >, while an escaped &gt; is text — Google
    // Books' "&gt;50 recipes" must stay ">50 recipes", not lose its symbol.
    .replace(/^[ \t]*>[ \t]?/gm, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .split('\n')
    .filter((line) => !/^\s*\[\d+\]:\s*http/i.test(line))
    .join('\n')
    .replace(/\(\[source\]\[\d+\]\)/gi, '')
    .replace(INLINE_LINKS, unlinked)
    // Reference-style links: Open Library's work records quote reviews as "[Comment by X][1]"
    // with the target defined on a line already dropped above, leaving bare brackets on the page.
    .replace(/\[([^[\]\n]+)\]\[[^[\]\n]*\]/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length >= MIN_DESCRIPTION ? text : null;
}

/**
 * A candidate whose text fits what an item's fields take (ARCH.md §16 #123): every provider's record passes through
 * here as it is made, so whatever a lookup, a search or the backfill hands on can be stored as it is. A title, a list
 * of creators or a description over its limit is shortened at a sentence or a word, with an ellipsis (fitText).
 */
export const fitCandidate = (c: Candidate): Candidate => fitItemText(c);

/**
 * Where a candidate's cover preview is loaded from, by the browser, before anything is stored (`coverUrl` above is the
 * provider's own address; only a saved item's cover is fetched into R2). The pages that show candidates name these —
 * and only these — in their Content-Security-Policy's img-src (cspAllowImages, ARCH.md §16 #118), so a provider
 * added here needs its image host added too, or its previews fall back to the media icon:
 *
 * - Open Library: covers.openlibrary.org, which answers with a redirect to archive.org and on to one of the
 *   Internet Archive's numbered storage hosts — a policy checks every hop;
 * - Google Books: thumbnails at books.google.com (some editions' at books.googleusercontent.com);
 * - BoardGameGeek: cf.geekdo-images.com;
 * - Discogs: i.discogs.com, and st.discogs.com for its placeholder. Shown from Discogs to the person searching, as
 *   its terms allow — never stored (§16 #67).
 */
export const PREVIEW_IMAGE_SOURCES: readonly string[] = [
  'https://covers.openlibrary.org',
  'https://archive.org',
  'https://*.archive.org',
  'https://books.google.com',
  'https://books.googleusercontent.com',
  'https://cf.geekdo-images.com',
  'https://i.discogs.com',
  'https://st.discogs.com',
];
