// The command palette's answers (ARCH.md §16 #111): GET /palette?q= is what the dialog in the layout swaps in as
// someone types. Signed-in only — registered after the session middleware, so it is `no-store`, a signed-out request
// is sent to log in, and a temporary-password session never reaches it. Never a share page's: the items come from the
// full-text index, which matches private notes and `location`.
import { Hono } from 'hono';
import { paletteMatches } from '../db/queries';
import type { AppEnv } from '../env';
import { loadIdentity } from '../federation/keys';
import { navPages, partial } from '../views/layout';
import { PALETTE_MIN_QUERY, paletteQuery, PaletteResults } from '../views/palette';

const palette = new Hono<AppEnv>();

palette.get('/palette', async (c) => {
  const q = paletteQuery(c.req.query('q'));
  // The list is only ever a part of the dialog. Asked for as a page — a link followed, the address typed — it is the
  // search page for the same words, which is also where the palette's button leads without script.
  if (!c.req.header('HX-Request')) return c.redirect(q ? `/search?q=${encodeURIComponent(q)}` : '/search');
  const i18n = c.get('i18n');
  const federation = !!(await loadIdentity(c.env.FEDERATION_PRIVATE_KEY));
  const pages = navPages(c.get('user'), federation, i18n.t);
  // nothing typed, or a single letter: the app's pages, and nothing asked of D1; otherwise one call (a batch)
  const matches = q.length >= PALETTE_MIN_QUERY ? await paletteMatches(c.env.DB, q) : null;
  return partial(c, <PaletteResults q={q} pages={pages} matches={matches} />);
});

export default palette;
