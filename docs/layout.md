# Layout

Where everything lives, file by file. [CLAUDE.md](../CLAUDE.md) keeps the rules this map carries (which
code alone may touch D1, R2 and external APIs, route order, append-only migrations); ARCH.md §11 is the
architectural view.

```
src/index.ts       Hono app entry; route order matters: public (share, covers, fonts, auth) first,
                   then requireAuth, then protected routes. Origin-check CSRF on mutations.
src/routes/        pages + htmx partials + /api/lookup, /api/import; share.tsx (public share pages)
                   and shares.tsx (admin share management — don't confuse); api.tsx (the read-only
                   token API, /api/v1/…, ARCH.md §16 #88, mounted before the session middleware — a
                   token, never a cookie); discover.tsx (new from your authors, ARCH.md §16 #78);
                   trash.tsx (what was deleted in the last 30 days, admin-only; the snapshot and
                   restore are trashItems()/restoreFromTrash() in db/queries.ts, ARCH.md §16 #74);
                   now.tsx (Now reading & playing: every open read and the games and records played
                   lately, pinned in the sidebar; its one call is nowReadingAndPlaying() — ARCH.md §16 #104);
                   kosync.ts (KOReader's progress sync, /kosync/…, mounted before the session middleware and
                   skipped by the Origin check — a device's username and key, never a cookie — §16 #116) and
                   koreader.tsx (the member's side under /account: devices, linking a reported book; the panel
                   and the picker are views/koreader.tsx, the statements db/queries/kosync.ts)
src/views/         hono/jsx layout + components (page() helper wraps Layout + doctype)
src/routes/        pages + htmx partials + /api/lookup, /api/import + discover.tsx (new from your
                   api.tsx is the read-only token API (/api/v1/…, ARCH.md §16 #88), mounted before the session
                   middleware — a token, never a cookie;
                   authors, ARCH.md §16 #78) + share.tsx (public
                   share pages) and shares.tsx (admin share management — don't confuse)
                   + trash.tsx (what was deleted in the last 30 days, admin-only; the snapshot
                   and restore are trashItems()/restoreFromTrash() in db/queries.ts, ARCH.md §16 #74)
src/views/         hono/jsx layout + components (page() helper wraps Layout + doctype; partial() an htmx swap)
                   + i18n.tsx (the request's Translator as a hono/jsx context: useI18n() in any component,
                   Fill for a sentence with elements in it, the label helpers — ARCH.md §16 #93)
src/i18n/          the interface strings (ARCH.md §16 #93): strings.ts the English source, one key per string;
                   hi.ts and ta.ts full translations, `draft: true` until a native reader checks them;
                   index.ts — t(), n(), resolveLocale(), translator(), stringsFor() (the download),
                   parseTranslation() (the import). Pure data and functions: nothing here touches D1 or hono.
                   The download is routes/strings.tsx; the import lives in routes/settings.tsx with
                   public/translations.js reading the file in the browser; the per-request reads are
                   sessionAccount(), householdLocale(), shareWithLocale() in db/queries.ts
src/db/            schema.ts (Drizzle) + queries.ts — the ONLY code touching D1. queries.ts is the public face of
                   queries/, one module per domain (core, settings, accounts, libraries, shares, items, series,
                   bulk, loans, reads, quotes, reviews, wants, plays, yearreview, importexport, trash, custom, kosync):
                   import from queries.ts, never from a module (ARCH.md §16 #106); a new query goes in its
                   module and, if the app calls it, in queries.ts's list; a constant read at load time lives
                   in core.ts. src/db/federation.ts holds the connections' queries
src/metadata/      provider.ts + index.ts (chain/merge) + openlibrary, googlebooks, bgg,
                   discogs, musicbrainz — nothing else calls external APIs
src/lib/           auth.ts (pbkdf2, signed cookie), devices.ts (a session's device name from its User-Agent —
                   ARCH.md §16 #98), codes.ts (codes read off one screen and typed on another: the alphabet,
                   making one, reading it back — §16 #99, #100), pairing.ts (signing in from another device:
                   the code, the digits the phone types — §16 #99; the pages in routes/auth.tsx
                   and routes/account.tsx), recovery.ts (an admin's recovery code — §16 #100), kosync.ts (KOReader's protocol fields: a report
                   parsed, a fraction as a page, the generated username and password, the key's hash, the
                   throttle's limits — §16 #116), share.ts (public whitelist), csv.ts
                   (export + libib, Goodreads, StoryGraph and LibraryThing mappings, whose reads an import brings), covers.ts (with
                   fonts.ts, the only R2 code), fonts.ts (a household's display fonts: the sniffer, the
                   1 KB–2 MB caps, store, delete, serve, the checked face a page's font stylesheet takes — ARCH.md
                   §16 #96; the upload in routes/settings.tsx, the stylesheet (/fonts/<key>.<format>.css, §16 #118) in views/layout.tsx), reads.ts (each read: how reads decide status, the legacy mapping, the
                   export cell, Goodreads), reviews.ts (each member's review: the household
                   summary, the export's reviews cell), loans.ts (the export's loans cell),
                   names.ts (display names, and names peers send), plays.ts (the household's play
                   log for games and records: which types take plays, the export's plays cell —
                   ARCH.md §16 #54 — and a board game's players and winners, §16 #108), series.ts (series names and numbers, the gaps, each member's next up;
                   its queries are in db/queries.ts, its pages in routes/series.tsx, ARCH.md §16 #52),
                   formats.ts (the forms an item is held in, per kind; "also held as" lines and their
                   CSV cells; what a provider's format words map to — ARCH.md §16 #75),
                   language.ts (every ISO 639-1 language by name, the household default, what a provider's
                   or a file's code means — ARCH.md §16 #76),
                   feeds.ts (a share link's Atom and RSS: the XML, the dates, an entry's HTML — ARCH.md §16 #86;
                   the route is in routes/share.tsx, the queries in db/queries.ts; a link's ratings-and-reviews
                   feeds are written by it too — §16 #113),
                   quotes.ts (a quote's shape and tidying, the `quotes` CSV cell, what the Kindle import posts —
                   ARCH.md §16 #77; its pages are routes/quotes.tsx and views/quotes.tsx, the file's parsing
                   public/kindle.js),
                   search.ts (the search box's operators — author:, title:, tag:, status:, year:, lang:, type: — parsed
                   once and the FTS5 expression; searchItems in db/queries.ts applies them, ARCH.md §16 #80),
                   creators.ts (the people in a creators string — the twin of YEAR_CREATORS in queries.ts — and
                   what each kind calls them; its pages are routes/creators.tsx, the item page's links
                   views/creators.tsx, ARCH.md §16 #72),
                   condition.ts (a record's grades and their fixed scale), pressing.ts (what an add
                   and "Refresh from Discogs" may write into a record's details, and reading it back),
                   goals.ts (a reading goal's pace and limits; what counts is goalCountSql in queries.ts),
                   csp.ts (the Content-Security-Policy every page carries, and the two named ways a route adds to
                   its own — cspAllowWasm, cspAllowImages; the middleware in src/index.ts is the only place the
                   header is set — ARCH.md §16 #118),
                   lifecycles.ts (every status column that moves, as data: its states and each move's from and to —
                   borrow requests, recommendations, connections; src/db takes them from here, docs/state-machines.md
                   draws them, ARCH.md §16 #105),
                   limits.ts (every free-text field's length limit, in characters, and the three things done about
                   one: the form's refusal, the import's skipped row, the writing functions' last guard — and fitText,
                   for a provider's or a peer's text alone — ARCH.md §16 #123),
                   body.ts (how much of a POST's body is read: readLimited, the public forms' 16 KB and the signed-in
                   ceilings, as the two middlewares src/index.ts registers — §16 #123),
                   links.ts (purchase links: the http(s) check, the export's want and link cells — §16 #53),
                   dates.ts (how every page writes a date: 2026-09-28, and 2026-09-28 18:28 with a time —
                   display only; public/scan-review.js writes a scan's time the same way — and today
                   where the device is, from its `tz` cookie: `todayOf(c)` in views/layout.tsx, ARCH.md §16 #69),
                   yearreview.ts (the Year in review page's shapes and arithmetic; its one batch is
                   yearInReview() in queries.ts, its page routes/yearreview.tsx — ARCH.md §16 #59; a share
                   link's twin is shareYear(), drawn by views/share-year.tsx from routes/share.tsx — §16 #115)
                   games.ts (a board game's weight bands, the play-tonight filters, and what "Refresh
                   from BGG" may fill; the filtering SQL is gamesForTonight in queries.ts, the page
                   routes/play.tsx, ARCH.md §16 #60),
                   spin.ts (the records' twin: the spin-tonight filters — format, tag, decade, not played
                   lately; the SQL is recordsForTonight in queries.ts, the page routes/spin.tsx, which
                   shares play.tsx's list and pick — ARCH.md §16 #107),
                   money.ts (purchase prices: minor units, parsing, exact formatting, currency codes —
                   ARCH.md §16 #61),
                   custom.ts (the household's custom fields: what a value may be by kind, the item form's
                   values, what a share page may show, the export's `custom` cell by name — ARCH.md §16 #95;
                   the panel is in routes/settings.tsx, the queries in db/queries.ts)
src/reminders.ts   the hourly cron: wakes each device that asked, in its own morning (ARCH.md §16 #130). With
                   lib/push.ts (the key, the allowed push services, one empty push), db/queries/reminders.ts,
                   routes/reminders.tsx (Account's panel, /reminders/due) and public/reminders.js
src/lib/webauthn.ts  passkeys' checks (ARCH.md §16 #131); routes/passkeys.tsx (the login button, Account's panel),
                   db/queries/passkeys.ts, public/passkeys.js
src/federation/    connections between instances (docs/proposals/connections.md): keys,
                   RFC 9421 signing profile, peer HTTP, messages, item whitelist (items.ts),
                   feed pulls (feed.ts), receiving comments, borrowing and recommendations
                   (comments.ts, borrowing.ts, recommendations.ts, dispatched by directed.ts),
                   the outbox (outbox.ts), public routes, and the FEDERATION_OFFLINE switch
                   (offline.ts, ARCH.md §16 #92: a restored copy contacts no peer). Its D1 queries live in
                   src/db/federation.ts; admin pages in routes/connections, Feed in routes/feed,
                   comments in routes/comments, recommendations in routes/recommendations,
                   shelves/requests/Borrowed and the Loans-page section in routes/borrowing — Borrowed
                   is every household's page since ARCH.md §16 #82, its people section first,
                   in-app notifications in routes/notifications (recorded in src/db/federation.ts)
src/routes/print.tsx  what is printed on paper (ARCH.md §16 #110): an item's catalogue card, a shelf page's cards
                   (the shelf's own listing, shelfListing() in routes/libraries.tsx) and bookplates; what a card
                   may carry is toCatalogueCard() in src/lib/cards.ts, a whitelist; the print rules are app.css's
public/            app.css, boot.js (what runs before the first paint — <html class="js">, the table's hidden columns,
                   the data-confirm listener: the one script loaded without `defer`, where the layout's inline
                   scripts went; no page has inline code, ARCH.md §16 #118),
                   shown.js (posts the form a page carries for what it used to do as it was opened — mark Feed or
                   Notifications seen, pull connections' news — once the page is visible, and sets the unread badges
                   from the answer: a GET writes nothing, ARCH.md §16 #120), palette.js (the command palette's opening, closing and keyboard — ARCH.md §16 #111; its
                   dialog is views/palette.tsx, rendered by views/layout.tsx on every signed-in page, its answers
                   routes/palette.tsx, its one batch paletteMatches() in db/queries/items.ts), scanner.js, import.js, calibre.js (`calibredb`'s JSON as the rows a catalogue CSV gives, and the file's largest rating — ARCH.md §16 #124; the mapping is acceptCalibreRow() in lib/csv.ts, the matching mergeCalibreItems() in db/queries/importexport.ts), translations.js (the Members page reads a translation file in the
                   browser and posts it as JSON — ARCH.md §16 #93), qr.js (each share link's QR code, drawn on the Shared links
                   page from the vendored qrcode.js — ARCH.md §16 #85), app.js (also shrinks a chosen cover photo before the form
                   sends it, ARCH.md §16 #73), covers.js (swaps a cover that fails to
                   load for its media-icon box; app and share pages), spines.js (the spine view's colours: samples each cover on
                   a canvas, picks an ink at AA, remembers it in localStorage by cover key — ARCH.md §16 #109; the
                   shapes are src/lib/spines.ts, the markup src/views/spines.tsx) + vendor/ (htmx, zxing, the Eczar and Tiro Tamil fonts)
                   + the installed app (ARCH.md §16 #48): manifest.webmanifest, icons/, sw.js (keeps
                   only static files — never a page or API answer, never touches /share), offline.html
                   (static scan-only page; offline.js is its script), scan-queue.js (the device's IndexedDB queue of offline
                   scans: barcode + time only — offline, or with "Keep scanning" on, ARCH.md §16 #94) and
                   scan-review.js (the Add page's review list, and the "Add all" loop that posts
                   held barcodes to POST /api/scans/add twenty a request), stocktake.js (a stocktake's walk —
                   its own IndexedDB list of barcode + time, the camera's sink, and the loop that posts the
                   walk to POST /libraries/:id/stocktake/report 500 a request and joins the answers; the page and
                   the report are routes/stocktake.tsx, the one batch src/db/queries/stocktake.ts — ARCH.md §16 #112)
                   + bgg/ (BGG's "Powered by BGG" logos, committed unmodified — its API terms
                   require them beside its data; src/views/attribution.tsx, ARCH.md §16 #44 —
                   Discogs' credit, text only, lives there too, §16 #63)
                   + google/ (Google's "powered by Google" logo, unmodified: beside the Add page's book
                   results only; a book's own credit is words, `bookCredit()` in attribution.tsx — §16 #134)
                   + _headers (Cloudflare serves these files before the Worker runs, so
                   secureHeaders() never sees them: X-Frame-Options and nosniff for every one, and for
                   offline.html — the one page among them — the Content-Security-Policy and
                   Permissions-Policy the Worker's pages carry (§16 #118; test/csp.spec.ts holds the words),
                   Cache-Control left at the asset server's revalidate-always default; never served
                   itself; honoured by wrangler dev and the tests' ASSETS binding alike)
migrations/        append-only: drizzle-generated + custom SQL (FTS5/triggers)
test/              auth, csv/libib mapping, barcode routing, share whitelist, FTS smoke;
                   apply-migrations.ts resets + re-migrates D1 before EVERY test and fails
                   any test that logs an error it didn't capture and check (console.ts),
                   and fetch-mock.ts stubs outbound fetch (see §16 #25); public/ is bound
                   as ASSETS for tests only, to read static files as served (§16 #48)
scripts/           demo-build.mjs + demo-static.mjs (+ its .d.mts, for the test under tsc) (the static demo: a seeded scratch instance crawled into
                   demo/ for GitHub Pages — ARCH.md §16 #89; the pure parts tested), vendor.mjs (postinstall), deploy.mjs (D1_DATABASE_ID → temp config) + deploy-guard.mjs
                   (+ its .d.mts) (what a machine with a .deploy.env may publish — §16 #133), deploy-addresses.mjs (+ its .d.mts)
                   (WORKERS_DEV=off: a deploy without the workers.dev and preview addresses — §16 #136),
                   backup.mjs + backup-dir.mjs (a same-day backup never overwrites),
                   backup-objects.mjs + object-keys.mjs (the bucket's covers and fonts, and putting them back),
                   wrangler-remote.mjs + remote-config.mjs (real db id → temp config), database-id.mjs (+ its
                   .d.mts) (which id: D1_DATABASE_ID, the config's own, or a fork's database found by name; the
                   library's branch — §16 #101), workers-build.mjs (wrangler.jsonc's custom build: a fork's build
                   finds or creates its database and migrates it) + fork-database.mjs (that, shared with deploy.mjs),
                   seed-demo.mjs + seed-rows.mjs (+ its .d.mts) (the demo's rows, which a test holds to the
                   import's columns), hash-password.mjs, federation-keygen.mjs,
                   reset-admin.mjs + reset-link.mjs (+ its .d.mts) (a locked-out admin's reset link — the
                   SQL in reset-link.mjs, which a test runs; ARCH.md §16 #100),
                   backfill-remote.mjs + ts-resolve.mjs (runs src/metadata under Node),
                   a11y.mjs (the runtime accessibility audit; eslint.config.mjs is the static one)
runbooks/          operational guides: deploy, updating (for self-hosters), backup/restore, accounts,
                   connections, the read-only API, the libib, Goodreads, StoryGraph, LibraryThing and Kindle
                   imports, metadata backfill, record covers (a one-off), Cloudflare Access (optional, §16 #136),
                   troubleshooting — update when ops procedures change
.github/           CI (typecheck + lint + test, and the a11y audit as its own job; no secrets,
                   never pull_request_target), release (on a vX.Y.Z tag: publishes
                   changelog/vX.Y.Z.md; never deploys),
                   dependabot (minor/patch grouped, majors alone), CODEOWNERS
CHANGELOG.md       the release index: one line per release, newest first (ARCH.md §16 #42)
changelog/         vX.Y.Z.md per release, each with an Upgrading section; unreleased.md for PRs
docs/              privacy.md, conventions.md, layout.md: the detail behind CLAUDE.md; proposals/;
                   perf/ (the query analysis, ARCH.md §16 #68); adding-a-column.md and
                   adding-a-provider.md, the two contributor guides
docs/features/     what Nalanda does, one page per area (cataloguing, reading, shelves and search,
                   imports and exports, sharing, lending, connections, members and privacy, on your
                   phone), indexed by its README.md and linked from the root README — each page
                   links the runbooks and decisions it rests on; a feature isn't documented until
                   its page says what the code does
docs/decisions/    the decision log, one file per decision, indexed by ARCH.md §16 — cite a
                   decision as "ARCH.md §16 #N", and the index resolves it
docs/screenshots/  README imagery, captured from seeded demo data — never real catalog data
docs/social-card.png  the 1280×640 card a link draws: the demo's `og:image` (copied in as og.png by the demo build) and,
                   uploaded by hand, the repository's social preview on GitHub — seeded data only (ARCH.md §16 #135)
```
