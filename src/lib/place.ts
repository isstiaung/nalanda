// Roughly where a request came from, for the page that approves a device (ARCH.md §16 #122): the city, region and
// country Cloudflare's own lookup put on the request (`request.cf`) — city-level at best, wrong behind a VPN, absent in
// tests, and under `wrangler dev` whatever miniflare supplies (the developer's own, looked up once, or a placeholder). Pure: what is read out of `cf`, how short it is kept, and how it is compared. It is
// read for two requests only — the one that opens a "Sign in with your phone" request, kept on that pairing row for its
// five minutes, and the one that shows the approve page, kept nowhere — and never logged.

/** The longest "City, Region" kept. Cloudflare's names are short; whatever isn't is cut. */
export const MAX_PLACE = 80;
const MAX_PART = 40;

/** What is kept of where a device is: "Pune, Maharashtra" (either part, or neither), and the country's two letters. */
export type Place = { place: string | null; country: string | null };

export const NOWHERE: Place = { place: null, country: null };

/** A name as text to show: a string, without control or direction-changing characters, in one line, cut to a length. */
function part(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Cut to `max` characters, never through the middle of one (a surrogate pair). */
const cut = (s: string, max: number): string => Array.from(s).slice(0, max).join('').trim();

/** A country as two capital letters, or null: not `XX` (Cloudflare's "unknown") nor `T1` (Tor), which are no country. */
function countryCode(raw: unknown): string | null {
  return typeof raw === 'string' && /^[A-Z]{2}$/.test(raw) && raw !== 'XX' ? raw : null;
}

/** Where `request.cf` says a request came from; everything null when there is no `cf`, or nothing usable in it. */
export function placeOf(cf: unknown): Place {
  if (!cf || typeof cf !== 'object') return NOWHERE;
  const { city, region, country } = cf as Record<string, unknown>;
  const c = cut(part(city), MAX_PART);
  const r = cut(part(region), MAX_PART);
  const place = cut([c, r && r !== c ? r : ''].filter(Boolean).join(', '), MAX_PLACE);
  return { place: place || null, country: countryCode(country) };
}

/** A country's name in the page's language ("India", "भारत"), or its two letters where the runtime has no name for it. */
export function countryName(code: string, locale: string): string {
  try {
    return new Intl.DisplayNames([locale, 'en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** "Pune, Maharashtra, India" — whatever of it is known — or null when nothing is. */
export function placeLine(p: Place, locale: string): string | null {
  const parts = [p.place, p.country ? countryName(p.country, locale) : null].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}
