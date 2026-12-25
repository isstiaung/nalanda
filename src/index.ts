import { type Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { secureHeaders } from 'hono/secure-headers';
import { countUsers, getShareByToken, sessionAccount } from './db/queries';
import type { AppEnv, Bindings } from './env';
import { resolveLocale, translator } from './i18n';
import federationRoutes from './federation/routes';
import { hasSessionSecret, SESSION_COOKIE, sessionMatches, verifySessionToken } from './lib/auth';
import { serveCover } from './lib/covers';
import { PERMISSIONS_POLICY, policyFor } from './lib/csp';
import { serveFont } from './lib/fonts';
import accountRoutes from './routes/account';
import apiRoutes from './routes/api';
import addRoutes from './routes/add';
import authRoutes, { setSessionCookie } from './routes/auth';
import borrowingRoutes from './routes/borrowing';
import bulkRoutes from './routes/bulk';
import commentsRoutes from './routes/comments';
import connectionsRoutes from './routes/connections';
import dashboardRoutes from './routes/dashboard';
import feedRoutes from './routes/feed';
import goalRoutes from './routes/goals';
import nowRoutes from './routes/now';
import importExportRoutes from './routes/importexport';
import itemRoutes from './routes/items';
import koreaderRoutes from './routes/koreader';
import passkeysRoutes, { passkeySignIn } from './routes/passkeys';
import remindersRoutes from './routes/reminders';
import kosyncRoutes, { isKosyncPath } from './routes/kosync';
import printRoutes from './routes/print';
import libraryRoutes from './routes/libraries';
import loanRoutes from './routes/loans';
import { MISSING_ASSET, notFound } from './routes/notfound';
import notificationsRoutes from './routes/notifications';
import paletteRoutes from './routes/palette';
import playRoutes from './routes/play';
import spinRoutes from './routes/spin';
import recommendationsRoutes from './routes/recommendations';
import searchRoutes from './routes/search';
import settingsRoutes from './routes/settings';
import stringsRoutes from './routes/strings';
import shareRoutes, { clearSharePageCache } from './routes/share';
import stocktakeRoutes from './routes/stocktake';
import shareAdminRoutes from './routes/shares';
import seriesRoutes from './routes/series';
import creatorRoutes from './routes/creators';
import trashRoutes from './routes/trash';
import discoverRoutes from './routes/discover';
import quoteRoutes from './routes/quotes';
import tagRoutes from './routes/tags';
import wantRoutes from './routes/wants';
import yearReviewRoutes from './routes/yearreview';
import { sendReminders } from './reminders';
import { displayFaceSheet } from './views/layout';
import { publicBodyLimit, signedInBodyLimit } from './lib/body';

const app = new Hono<AppEnv>();

// Connected households' pages load covers from here (docs/proposals/connections.md §7), which
// secureHeaders' same-origin resource policy would block. Registered first, so it runs last on the
// way out: it relaxes that policy for covers alone, and only on an instance with a federation key.
app.use('/covers/*', async (c, next) => {
  await next();
  if (c.env.FEDERATION_PRIVATE_KEY && c.res.status === 200) {
    c.res.headers.set('cross-origin-resource-policy', 'cross-origin');
  }
});

// nosniff, frame denial, HSTS, the cross-origin policies.
// Referrer policy must NOT be no-referrer: browsers apply referrer policy to the
// Origin header too, sending `Origin: null` on same-origin form posts — which
// would make our own CSRF check reject every login.
// Nothing frames a page of this app, so the answer is DENY — the same thing the policy below says as
// `frame-ancestors 'none'`, for a browser that reads only the older header.
app.use(secureHeaders({ referrerPolicy: 'strict-origin-when-cross-origin', xFrameOptions: 'DENY' }));

// The Content-Security-Policy (ARCH.md §16 #118), on every answer, set here and nowhere else: registered before every
// route, so it runs after each on the way out — a page, an htmx partial, a share page from this isolate's cache, the
// login redirect, a 404, a 500 from onError. A page gets the strict policy of src/lib/csp.ts — its own files only, no
// inline script, style or handler, no eval — plus only what its route asked for by name (cspAllowWasm for the
// scanner's pages, cspAllowImages for a provider's previews or a connected household's covers). Anything that isn't
// a page — JSON, CSV, a feed, text, a redirect — gets `default-src 'none'`. A cover and a font keep the sandboxing
// policy they are served with. Permissions-Policy rides along: the camera and the clipboard for this origin alone,
// what the app never uses switched off.
//
// And `X-Robots-Tag: noindex` (§16 #135): a household's library is never listed by a search engine. A share page said
// so already; here every answer the Worker gives does — the sign-in page, a one-time link, a cover — whatever a
// robots.txt in front of the instance says (a host's zone may put its own, allowing crawlers, before public/robots.txt).
app.use(async (c, next) => {
  await next();
  const headers = c.res.headers;
  headers.set('x-robots-tag', 'noindex');
  if (!headers.has('content-security-policy')) headers.set('content-security-policy', policyFor(headers.get('content-type'), c.get('csp')));
  headers.set('permissions-policy', PERMISSIONS_POLICY);
});

// CSRF: SameSite=Lax cookies + same-site check on every mutation (ARCH.md §8).
// Sec-Fetch-Site is the primary signal (sent by all modern browsers, immune to
// referrer-policy quirks); the Origin comparison is the legacy fallback.
app.use(async (c, next) => {
  // KOReader's sync (§16 #116) is no browser and holds no session: each request carries its own username and key, which
  // are what protect it — never this check, which must not refuse a device for a header a browser would send. Exempt
  // by path, narrowly: only /kosync and what is under it, every one of which answers before the session middleware and
  // reads no cookie. A browser can't use the exemption for anything: a cross-site form can only POST, and the one POST
  // there is registration, always refused; a PUT or a custom header needs a CORS preflight nothing here answers.
  if (isKosyncPath(c.req.path)) return next();
  const method = c.req.method;
  const mutation = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
  if (mutation) {
    const site = c.req.header('sec-fetch-site');
    const origin = c.req.header('origin');
    const allowed = site
      ? site === 'same-origin' || site === 'none' // none = direct user navigation
      : !origin || origin === new URL(c.req.url).origin;
    if (!allowed) {
      // htmx shows its own fixed sentence for this refusal, chosen by this header's value and never by the body (§16 #65)
      if (c.req.header('HX-Request')) c.header('X-Nalanda-Refused', 'origin');
      return c.text('Forbidden', 403);
    }
  }
  await next();
  // Writes invalidate, coarsely: any successful mutation by a signed-in session clears this isolate's share-page
  // cache so edits/rotations go public here immediately. Other isolates converge within the cache TTL (ARCH.md §16
  // #19). Only the methods that can write: an anonymous HEAD or OPTIONS changes nothing, and used to empty the cache
  // all the same. And only a session's: `user` is set by the session middleware alone for these methods (the API's
  // tokens are GET-only), so nobody without a cookie can empty the cache — a bare POST /auth/logout or a failed login
  // used to, as often as it was sent, turning every share view into a fresh render against D1. No public POST needs
  // the clear, because none changes what a share page shows: login, logout, /pair, /pair/scan and /pair/scan/status (the new device's poll, a POST since §16 #120) write sessions and
  // throttle rows; /join and /recover set a password; /setup makes the first admin and empty shelves, before any
  // share can exist; the federation inbox, /federation/connect and /federation/feed/check write connections' own
  // tables (requests, comments, recommendations, a loan's return), none of which a share page reads. A public POST
  // that ever does write an item, a review, a want, a share or a setting must clear here too.
  // Nor do the POSTs a page sends for having been shown (§16 #120): they move the asker's own read marks, prune old
  // notifications and start the pull of connections' news — the tables the inbox writes, as above — and they ran from
  // GETs, which never cleared anything, until a GET stopped writing. One arrives with every visit to Feed or Loans;
  // clearing for each would re-render every share page after every such visit.
  if (mutation && c.res.status < 400 && c.get('user') && !SHOWN_POSTS.has(c.req.path)) clearSharePageCache();
});

/** The POSTs public/shown.js sends (§16 #120): none writes anything a share page shows. */
const SHOWN_POSTS: ReadonlySet<string> = new Set(['/notifications/seen', '/feed/seen', '/feed/pull']);

// A public POST — login, setup, pairing, a one-time link, recovery — reads at most a few kilobytes of body, counted
// as it arrives, and answers 413 past that before its handler runs: no D1 call, no PBKDF2 (§16 #123).
app.use(publicBodyLimit);

// ---- public: setup/login/logout, share links, cover images, the household's display fonts ----
app.route('/', authRoutes);
app.route('/', passkeySignIn); // the login page's passkey button (§16 #131)
app.route('/share', shareRoutes);
app.get('/covers/:key', (c) => serveCover(c.env.COVERS, c.req.param('key')));
// a random key like a cover's, and public like one (§16 #96): the login page and share pages set their titles in it
// — beside each, at /fonts/<key>.<format>.css, the few rules that name it: a stylesheet, where it was a <style> in the page (§16 #118)
app.get('/fonts/:key', (c) => displayFaceSheet(c.req.param('key')) ?? serveFont(c.env.COVERS, c.req.param('key')));

// ---- public: connections between instances — signature-authenticated, 404 unless enabled ----
// (docs/proposals/connections.md). Peers never hold a session, so this sits before the session middleware.
app.route('/', federationRoutes);

// ---- the read-only API (ARCH.md §16 #88): a member's token, never a cookie — so it sits before the session middleware ----
app.route('/', apiRoutes);

// ---- KOReader's progress sync (ARCH.md §16 #116): a device's username and key on each request, never a cookie ----
// Everything under /kosync answers here, a route or a 404, so no request there ever reaches the session middleware.
app.route('/', kosyncRoutes);

// ---- front door: with HOME_SHARE_TOKEN set, anonymous "/" lands on that share ----
// The token lives in a secret so the front page can be repointed (e.g. after a share
// rotation) with `wrangler secret put HOME_SHARE_TOKEN` — no code deploy. Signed-in
// users keep their dashboard; a stale token falls through to the login redirect
// instead of 404ing the front door. (ARCH.md §16 #21)
app.get('/', async (c, next) => {
  const homeToken = c.env.HOME_SHARE_TOKEN;
  // an htmx request (Read next's Another) is someone in the app, never a visitor: a lapsed session goes to log in (§16 #65)
  if (!homeToken || c.req.header('HX-Request')) return next();
  const session = getCookie(c, SESSION_COOKIE);
  if (await verifySessionToken(c.env.SESSION_SECRET, session, Math.floor(Date.now() / 1000))) return next();
  const share = await getShareByToken(c.env.DB, homeToken);
  return share ? c.redirect(`/share/${homeToken}`) : next();
});

/**
 * Sends the person to another page. A browser's navigation gets the 302 it always did. An htmx request would follow a
 * 302 itself and swap the page it lands on — the whole login page — into the section it targets, so it gets
 * `HX-Redirect` instead, which htmx answers by loading that URL as the page (§16 #65). Its status isn't a 2xx, so a
 * script's own fetch with the header (the Add page's review list) sees a refusal, and its body is a sentence for one.
 */
function sendTo(c: Context<AppEnv>, url: string, status: 401 | 403, reason: string) {
  if (!c.req.header('HX-Request')) return c.redirect(url);
  c.header('HX-Redirect', url);
  return c.text(reason, status);
}

// ---- everything registered below this middleware requires a session ----
app.use(async (c, next) => {
  // a file that isn't there, asked for by a tag, not a person: a plain 404 whoever asks, and no session lookup
  if (MISSING_ASSET.test(c.req.path)) return c.text('Not found', 404);
  const token = getCookie(c, SESSION_COOKIE);
  const session = await verifySessionToken(c.env.SESSION_SECRET, token, Math.floor(Date.now() / 1000));
  // The row check is instant revocation, and its key is who the cookie was made for: an id can be reused, a key
  // can't (§16 #56), so a removed member's cookie signs in nobody — not whoever is given their id next. Its generation
  // is whether this session still counts (§16 #70): "Sign out other devices", a new password or a reset moves it on.
  // The same call brings what the page renders in (§16 #93): the household's language, and its own translation and
  // display font (§16 #96) for the locale this member resolves to — one batch, so a translated page costs no call more
  // than an English one.
  // A cookie made since device sessions (§16 #98) names one, and signs in only while that row lives in the account's
  // key and generation, within its sliding 30 days: signed out on Account, or by logout, it signs nobody in. A cookie from
  // before names none, and is good until it expires, as it always was.
  const account = session ? await sessionAccount(c.env.DB, session.userId, session.sid) : null;
  const row = account?.user ?? null;
  const deviceLive = !session?.sid || (!!account?.device && !!row && account.device.sessionKey === row.sessionKey && account.device.generation === row.sessionGeneration);
  const user = row && sessionMatches(session, row) && deviceLive ? row : null;
  if (!user || !account || !session) {
    if ((await countUsers(c.env.DB)) === 0) return sendTo(c, '/setup', 401, 'Nalanda isn’t set up yet — reload the page.');
    return sendTo(c, '/login', 401, 'Signed out — reload and sign in.');
  }
  c.set('user', {
    id: user.id,
    username: user.username,
    role: user.role,
    mustChangePassword: user.mustChangePassword,
    sessionKey: user.sessionKey,
    sessionGeneration: user.sessionGeneration,
    locale: user.locale,
  });
  c.set('i18n', translator(resolveLocale(user, { language: account.language }), account.translation, account.font));
  c.set('householdLanguage', account.language);
  c.set('sessionId', session.sid ?? null);
  // A temporary password reaches the Account page and the password change, and nothing else — not the display name,
  // not "Sign out other devices", not a token: own-account actions all, but whoever holds the temp password isn't
  // yet shown to be the member, and a display name set here would go out on share pages with names on.
  if (user.mustChangePassword && !mustChangeMayReach(c.req.method, c.req.path)) {
    return sendTo(c, '/account', 403, 'Choose a new password first — reload the page.');
  }
  await next();
  // Nothing served to a signed-in person stays in the browser either (§16 #48 keeps the service worker out of it;
  // this keeps the browser's own cache out): a page with notes, locations, borrowers or a minted password is not
  // kept, so Back or a restored tab on a shared device after a logout shows none of it. Share pages, covers, static
  // files and the login page are served before this middleware and cache as they did.
  c.res.headers.set('cache-control', 'no-store');
  // used for the first time in a day: the session slid, and so does its cookie (§16 #98) — set on the response the
  // handler made, whatever it is (a page, a redirect, the export's own Response), so no slide goes without its cookie
  if (session.sid && account.device?.touched && hasSessionSecret(c.env.SESSION_SECRET)) await setSessionCookie(c, c.env.SESSION_SECRET, user, session.sid);
});

/** What a session that must still change its temporary password may reach (logout is public, before this middleware). */
function mustChangeMayReach(method: string, path: string): boolean {
  return method === 'POST' ? path === '/account/password' : path === '/account';
}

// …and a signed-in one at most what its kind takes: a megabyte of form, eight of an upload or of an import's JSON
// batch (§16 #123). After the session check, so nobody signed out has a body read at all.
app.use(signedInBodyLimit);

app.route('/', dashboardRoutes);
app.route('/', goalRoutes);
app.route('/', nowRoutes); // what's being read and played, in the app only (§16 #104)
app.route('/', yearReviewRoutes); // the app's own: a share link's is routes/share.tsx's, by its switch (§16 #59, #115)
app.route('/', playRoutes);
app.route('/', spinRoutes); // the records' twin of it (§16 #107)
app.route('/', libraryRoutes);
app.route('/', stocktakeRoutes); // a shelf checked against what was scanned along it, in the app only (§16 #112)
app.route('/', shareAdminRoutes);
app.route('/', itemRoutes);
app.route('/', printRoutes); // catalogue cards and bookplates, on paper (§16 #110)
app.route('/', bulkRoutes);
app.route('/', addRoutes);
app.route('/', loanRoutes);
app.route('/', tagRoutes);
app.route('/', seriesRoutes);
app.route('/', creatorRoutes);
app.route('/', trashRoutes); // admin-only inside; nothing here is public (§16 #74)
app.route('/', discoverRoutes); // new from your authors, in the app only (§16 #78) // in the app only: share pages show creators and publishers as text (§16 #72)
app.route('/', quoteRoutes); // a member's quotes, in the app only (§16 #77)
app.route('/', wantRoutes);
app.route('/', searchRoutes);
app.route('/', paletteRoutes); // the command palette's answers, in the app only (§16 #111): the index matches notes and locations
app.route('/', importExportRoutes);
app.route('/', accountRoutes);
app.route('/', passkeysRoutes); // a member's passkeys, under /account (§16 #131)
app.route('/', remindersRoutes); // reminders of due dates on a member's own device (§16 #130)
app.route('/', koreaderRoutes); // a member's KOReader devices and the books they report, under /account (§16 #116)
app.route('/', stringsRoutes); // the interface strings as JSON, for translators (§16 #93): signed in, any member
app.route('/', settingsRoutes);
app.route('/', connectionsRoutes);
app.route('/', feedRoutes);
app.route('/', commentsRoutes);
app.route('/', borrowingRoutes);
app.route('/', recommendationsRoutes);
app.route('/', notificationsRoutes);

app.notFound(notFound);
app.onError((err, c) => {
  console.error(err);
  return c.text('Something went wrong.', 500);
});

/** The hourly cron (wrangler.jsonc) sends reminders of due dates (ARCH.md §16 #130), and does nothing else. */
const scheduled = async (_: ScheduledController, env: Bindings) => sendReminders(env);

export default Object.assign(app, { scheduled });
