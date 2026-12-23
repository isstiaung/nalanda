// Google Books works keyless (lower quota); GOOGLE_BOOKS_KEY raises it.
// It usually contributes the description Open Library's search API lacks.
import { fetchWithTimeout, USER_AGENT } from '../env';
import { languageFromProvider } from '../lib/language';
import { cleanDescription, fitCandidate, type Candidate, type MetadataProvider } from './provider';

type Volume = {
  id?: string;
  volumeInfo?: {
    title?: string;
    authors?: string[];
    publisher?: string;
    publishedDate?: string;
    description?: string;
    pageCount?: number;
    language?: string; // 'en', 'en-US'
    imageLinks?: { thumbnail?: string };
    industryIdentifiers?: Array<{ type: string; identifier: string }>;
    // Deliberately unread (ARCH.md §16 #52). Checked 2026-09-30: most volumes, the Expanse and Harry Potter among them,
    // carry no seriesInfo at all; the few that do (Play Books comics, mostly) give a display number and a seriesId but
    // never the series' name, and /books/v1/series/get, which has it, refuses an API key ("Expected OAuth2 access
    // token"). A number with no series to put it in fills nothing.
    seriesInfo?: unknown;
  };
};

/** A Google Books volume id as the API writes one: letters, digits, `-` and `_`. Anything else is not kept. */
export const GOOGLE_VOLUME_ID = /^[A-Za-z0-9_-]{1,40}$/;

export function googleBooks(apiKey?: string): MetadataProvider {
  async function query(q: string, limit: number): Promise<Candidate[]> {
    const key = apiKey ? `&key=${apiKey}` : '';
    const url = `https://www.googleapis.com/books/v1/volumes?q=${encodeURIComponent(q)}&maxResults=${limit}${key}`;
    const res = await fetchWithTimeout(url, { headers: { 'User-Agent': USER_AGENT } });
    if (!res.ok) return [];
    const data = (await res.json()) as { items?: Volume[] };
    return (data.items ?? [])
      .map((v) => {
        const info = v.volumeInfo;
        if (!info?.title) return null;
        const isbn13 = info.industryIdentifiers?.find((i) => i.type === 'ISBN_13')?.identifier;
        const isbn10 = info.industryIdentifiers?.find((i) => i.type === 'ISBN_10')?.identifier;
        const candidate: Candidate = {
          mediaType: 'book',
          title: info.title,
          creators: info.authors?.join(', '),
          publisher: info.publisher,
          published: info.publishedDate,
          description: cleanDescription(info.description) ?? undefined,
          length: info.pageCount,
          isbn13,
          isbn10Upc: isbn10,
          coverUrl: info.imageLinks?.thumbnail?.replace(/^http:/, 'https:'),
          ...(languageFromProvider(info.language) ? { language: languageFromProvider(info.language)! } : {}),
          // the volume's own id: what the credit beside its data links to (ARCH.md §16 #134)
          details: typeof v.id === 'string' && GOOGLE_VOLUME_ID.test(v.id) ? { google_books_id: v.id } : {},
          provider: 'googlebooks',
        };
        return fitCandidate(candidate);
      })
      .filter((c): c is Candidate => !!c);
  }

  return {
    id: 'googlebooks',
    mediaTypes: ['book'],
    async lookupByBarcode(code: string): Promise<Candidate | null> {
      const results = await query(`isbn:${code}`, 1);
      return results[0] ?? null;
    },
    async search(q: string): Promise<Candidate[]> {
      return query(q, 8);
    },
  };
}
