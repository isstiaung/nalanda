# Working conventions

The working conventions in full. [CLAUDE.md](../CLAUDE.md) keeps each one in short form, every "never"
included; this file has the whole rule, the functions that carry it and the ARCH.md §16 decision behind
it. The stack, platform, styling, test and D1-budget notes here are the long form of CLAUDE.md's Stack and
Hard constraints bullets.

## Stack and platform

Settled — don't re-litigate without updating ARCH.md.

- TypeScript on Cloudflare Workers. Hono + `hono/jsx` SSR, htmx partials. No SPA, no React,
  no client-side bundler (ARCH.md §17).
- D1 (SQLite) + **Drizzle ORM**: schema in `src/db/schema.ts`; `drizzle-kit generate` emits SQL
  into `migrations/`; **wrangler** applies them (one runner). FTS5 + its sync triggers are a
  hand-written `drizzle-kit generate --custom` migration — Drizzle's DSL can't express them (Migrations, below).
- R2 for cover art. Metadata providers behind `src/metadata/provider.ts`: Open Library + Google
  Books (books, keyless-capable), BoardGameGeek XML API2 (games: name search only, no barcode
  lookup, needs `BGG_TOKEN` — registration-only since 2025), Discogs (vinyl, **has** barcode
  search, needs `DISCOGS_TOKEN`). A record's stored cover comes only from the Cover Art Archive via
  MusicBrainz (`recordCover()`, keyless, one request a second) — **never a Discogs image**
  (Restricted Data); `fetchCover()` refuses discogs.com hosts on every path (ARCH.md §16 #67). Apple's hosts are refused the same way, and iTunes
  is never asked (§16 #134); books carry Google Books' and Open Library's credit (`bookCredit()`, `<BookCredit>`).
- htmx and ZXing-WASM are pinned devDependencies copied to `public/vendor/` by
  `scripts/vendor.mjs` (postinstall) — never hotlinked from a CDN, never imported into the
  Worker bundle.
- Runtime npm deps: `hono`, `drizzle-orm`, `fast-xml-parser` (BGG is XML; Workers has no
  DOMParser). Adding another needs a strong reason.
- Free plans only: Workers, D1, R2. Never introduce paid CF features (Images, Queues, paid
  Durable Objects) or any AWS service.
- **10 ms CPU per request** (ARCH.md §12): no server-side image processing; no server-side bulk parsing — CSV
  imports are parsed in the browser and posted as JSON batches; the Export button fetches
  `/export.csv` 250 items a request (`?after=<id>`) and joins them in the browser (ARCH.md §16
  #38). A page also ends at 1,000 loans, and an import batch closes at 1,000 (§16 #57).
- Password hashing is WebCrypto PBKDF2 only (100k iterations — also workerd's cap). Never add
  bcrypt/argon2 packages (pure-JS, blows the CPU budget).
- Workers is not Node: no `fs`/`net`/native modules, no `nodejs_compat` flag — fetch, WebCrypto
  and Web Streams only.
- Data portability: every user-visible field must round-trip through `/export.csv`; a new column
  isn't done until export and import mapping cover it (docs/adding-a-column.md). Reading goals are the
  exception: about people, not items; backups carry them (ARCH.md §16 #49).

## Commits and releases

- **Commit after every completed feature or architectural unit** — conventional messages
  (`feat:`, `fix:`, `docs:`, `chore:`, `test:`); never batch unrelated changes into one
  commit. Push only when asked.
- **Releases** (ARCH.md §16 #42) are SemVer. A release commit bumps the version with
  `npm version X.Y.Z --no-git-tag-version`, updates `src/version.ts` to match (a test checks),
  renames `changelog/unreleased.md` to `changelog/vX.Y.Z.md` with its heading
  (`## [X.Y.Z] - <date>`) and a one-sentence summary, creates a fresh `changelog/unreleased.md`,
  and adds the version's line to the CHANGELOG.md index. Its **Upgrading** block says:
  migrations and whether to back up, new secrets, compatibility with connections on older
  versions. PRs add their entries to `changelog/unreleased.md`. After it merges, tag main
  `vX.Y.Z`; the release workflow publishes `changelog/vX.Y.Z.md` (only for tags on main; v1.0.0,
  which predates the workflow, was published by hand). A migration that changes data, a new
  secret, or anything needing a manual step must be in Upgrading.

## Requests, rendering and accessibility

- Handlers render a full page normally, a partial when the `HX-Request` header is present —
  one handler, two renders.
- Accessibility (ARCH.md §18): WCAG 2.2 AA in both themes. `hx-*` only on forms, buttons and links,
  every field labelled, errors `role="alert"` (+ `invalid()` on their fields), colour never the only
  signal; a new page or htmx swap joins `scripts/a11y.mjs`, and `npm run lint` + `npm run a11y` pass.
- Mutations are POSTs; CSRF = `SameSite=Lax` session cookie + Origin-check middleware. **A GET handler writes
  nothing** (ARCH.md §16 #120) — not a "seen" mark, not a sweep, not work left for `waitUntil` that writes — and
  `test/get-never-writes.spec.ts` crawls every GET route the app registers (HEAD and OPTIONS too) over a D1 handle
  that fails on a write. A new GET route joins the crawl by being registered; one with a path parameter must be
  given realistic ids in that test's `addresses()`. What a page needs done because it was opened goes in a form
  (`<ShownPost>` in `src/views/layout.tsx`) that `public/shown.js` posts once the page is visible, with a button
  inside `<noscript>`; the handler answers `shownAnswer()` — the unread counts as JSON, or a 303 back. Housekeeping
  rides on a POST that already writes. The one exception is the session's daily slide, named in the test and in
  SECURITY.md; adding another means adding it to both, with its reason.
- **Today is the device's day** (ARCH.md §16 #69). The Worker's clock is UTC; `public/app.js` writes the
  browser's IANA zone into a `tz` cookie, and `todayOf(c)` (src/views/layout.tsx) reads it, falling back to
  UTC for a missing or unknown zone. Every date a page offers (Mark as finished, Log a play, Start) or a handler fills in
  when none is given (a first page's read, a loan, a return) comes from it: a route never takes a day from
  `new Date()` or lets SQL default one with `date('now')`. `todayUtc()` is for tests and for the bound on
  how late a date may be (`latestReadDate()`, tomorrow in UTC, at or after today anywhere). Stored
  timestamps are still shown as their UTC date.

## Interface strings

- **Every string a covered page shows is a key in `src/i18n/strings.ts`** (ARCH.md §16 #93), English
  the source, with `hi.ts` and `ta.ts` translating every key (a typecheck and test/i18n.spec.ts both
  hold them complete). A route reads the request's translator with `c.get('i18n')` (`i18nOf(c)` on a
  page with no session); a component with `useI18n()`; a sentence with a link or a `<strong>` in it
  goes through `Fill` with named slots, so the translation sets the word order. Placeholders are
  `{name}`; a count's forms are `<key>_one`/`<key>_other` through `n()`; never ICU. Add a key when
  you add a string to a covered page, and draft its Hindi and Tamil beside it — a page not yet
  covered stays English until the PR that covers it. Item data, usernames, display names and
  anything a member typed are never translated. A translated string is text: hono/jsx escapes it,
  and it never goes inside an inline handler (confirmations use `data-confirm`). The pages' own
  language is the resolved locale on `<html lang>`; share pages carry the household's, never a
  member's. The interface follows `site_settings.language` where shipped, a member's `users.locale`
  first; share pages the household's. Never render a string as raw HTML. The reads cost no call — a
  translated page costs no D1 call more: the session's batch, the share lookup's batch, Members' settings
  batch (`sessionAccount()`, `shareWithLocale()`, `membersSettings()`).

## Writes, accounts and permissions

- Deleting an item is `trashItems()` (ARCH.md §16 #74), never a bare `DELETE FROM items`: the
  snapshot and the delete are one batch, and the cover's object stays until the trash row is
  purged. Restoring is `restoreFromTrash()`, an import of the snapshot. Never add a soft-delete
  column to items: 88 reads would have to honour it, and one miss is a leak.

- A write and whatever depends on it are **one batch**: a change and the message it queues for a
  connection, the notification it records, its replay marker, an item and its tags (ARCH.md §16 #39).
  As separate calls, a failure between them leaves half a change that the path's own idempotency
  check then treats as done. Nothing after the batch may be able to fail the request.
- A **batch guard** is how a condition checked at write time refuses the whole batch: D1 runs a batch
  as one transaction and rolls all of it back when any statement fails, and a NULL written into a
  NOT NULL column is the one way, short of a trigger, to make a guard inside the batch do that. Use
  one when a write's dependants must not land if its condition fails — the edit form's `copies`
  against the loans out, a restore's title against its trash row, a removal's `role` against the
  admins left. The shape is `col = CASE WHEN <cond> THEN <value> ELSE NULL END`, or a subselect
  that comes back NULL; the route recognises it with `refusedBy(err, 'table.column')` and nothing
  else, and rethrows any other error. The guarded column must be NOT NULL and must not be able to
  go NULL for any other reason in that batch, or a real failure reads as a refusal. A WHERE-gated
  statement plus a check afterwards is not a guard: the rest of the batch has already landed.
  Cookies set `Secure` only on https so local dev login works.
- Auth model (ARCH.md §8): roles are just `admin`/`member` — no permission matrix; admins invite members,
  and reset a forgotten password, with **one-time links** (`/join/<secret>`, ARCH.md §16 #97) — kept as a hash,
  bound to the account's id and key, a week, used once — never a password an admin sees (a temporary password
  from before #97 still forces its change at first sign-in, `must_change_password`). User ids are reused (no AUTOINCREMENT), so a session names the id **and** `users.session_key`
  (random, set in the insert, never changed — ARCH.md §16 #56). Every path that
  inserts a user sets a key; anything else that remembers a person across time (an HMAC
  stamp, a cache) binds `accountIdentity()`, never the bare id. Which of an account's sessions
  still count is `users.session_generation` (ARCH.md §16 #70): the cookie names the generation it
  was made in (`g`, absent for 0), the middleware compares it with the row it already reads, and
  "Sign out other devices" (Account), a password change and an admin's reset each add one in the
  statement that writes — the device acting re-issues its own cookie with `signIn()` from the row
  returned. The key is never rotated for this: the identity stamps hang from it.
- **Device sessions** (ARCH.md §16 #98): each sign-in is also a `sessions` row the cookie names: live only in the
  account's key and generation and within 30 days of its last use (moved at most daily), ended by Log out or
  Account's per-device Sign out; `signIn()` makes the row, and whatever moves the generation deletes the account's
  rows in its batch.
- **Signing in from another device** (ARCH.md §16 #99): a code from Account typed at `/pair`, or the new device's QR
  approved on a signed-in phone by typing its number — five minutes, once, hashed, bound to key and generation; the
  approve page shows the asking device (name, `request.cf`'s rough place — untrusted text, on the pairing row only —
  and when) and takes a server-checked tick, without which the POST neither approves nor ends it (§16 #122; its
  privacy rules are docs/privacy.md, "Signing in a device"). Opening the code's QR or the approve page signs nobody
  in; only the new device's poll, with its cookie, claims, in one batch.
- **An admin's recovery code** (ARCH.md §16 #100) is made with the account at setup, shown once, kept hashed, used
  once at `/recover` and replaced in that batch; making one on Account takes the password, and any other new
  password (a change, a reset, a link) deletes it in its batch.
- **The login throttle** (ARCH.md §16 #121): login and the current-password check are throttled by
  `recordLoginAttempt()`: ten failures in ten minutes per IP (an IPv6 address by its /64, `addressKey()`) and per
  account, and thirty across everyone (a lockout anyone can cause, chosen; signed-in checks, a right recovery code
  and links pass it), counted in the statement that checks, *before* the password is verified, answered 429; every
  statement on `login_attempts` reads a range of its one index; an unknown username is checked against
  `DUMMY_HASH`. A temporary-password session reaches only `GET /account` and `POST /account/password`
  (`mustChangeMayReach()`).
- Members change their own reads, pages and review; admins anyone's, and only admins move
  one to another member. Check it in the route (403 with a reason) *and* in the statement
  that writes (the `Actor` guards in `src/db/queries/core.ts`). No permission matrix beyond this.

## Migrations

- Never hand-edit drizzle-generated migrations; hand-written SQL goes in `--custom`
  migrations. Migrations are append-only — never edit one that has been applied anywhere.
- **Migrations are additive only**, from 0063 on (ARCH.md §16 #102). A household's fork applies them
  the moment it syncs, unattended. So a migration creates tables, indexes, triggers and views, adds
  columns (nullable or with a default), and inserts rows. It may drop and re-create an index, a
  trigger, a view or the FTS index, which hold no data of their own. It never drops a table or a
  column, renames, or updates, deletes or replaces rows, and that rules out Drizzle's table rebuild
  for a changed column type. Instead, add a nullable column the code fills or derives, or a new
  table copied into, leaving the old one in place. `test/migrations-additive.spec.ts` enforces it.
- The FTS5 index and its three sync triggers (`items_fts_ai`/`_ad`/`_au`) are custom migrations —
  0001, 0032, 0045, 0054 — since Drizzle's DSL can't express them. The update trigger lists the
  six indexed columns (`AFTER UPDATE OF …`): an update that touches none of them writes no index
  rows (test/fts-sync.spec.ts). A column added to the index means a new custom migration that
  recreates the table, all three triggers with the new column, and a `'rebuild'`.
- The snapshot chain in `migrations/meta/` has a known gap at 0028: `0028_snapshot.json` was never
  committed, and `0029_snapshot.json`'s `prevId` names it. It is harmless — `drizzle-kit generate`
  diffs the schema against the newest snapshot only, which is current — and it stays as it is:
  don't "repair" it by renumbering or regenerating, which would touch applied migrations.

## Catalogue data

- **A free-text field takes its limit from `src/lib/limits.ts`** (ARCH.md §16 #123) — a new one adds its limit
  there, never a number in a route or a form — and all four places read it: the form's `maxlength`, the route's
  refusal, the import's skipped row (`importRowProblem()`), and the writing function's last guard (`assertItemText()`,
  `assertText()`, `assertTags()`, which throw `FieldTooLongError`). Count characters with `longerThan()` /
  `charCount()` — code points, never `.length`. **Refuse, never cut**: a form answers 400 with `tooLongSentence()` as
  its `role="alert"`, the field marked with `invalid()` and holding what was typed; an import leaves the row out
  whole and counts it in `tooLong`. Never `slice` a string that is stored — a cut can leave half a character. The
  one text that is shortened is text nobody here typed: a provider's goes through `fitCandidate()` and
  `cleanDescription()`, another household's through `fitItemText()` — at a sentence or a word, with an ellipsis. A
  description from a member's own file (Calibre's `comments`) is the member's: `tidyDescription()`, kept whole. A
  guard checks only the columns a write sets, so an item stored over a limit before limits existed can still be
  moved, tagged, lent, deleted and restored (`importItems(…, { stored: true })` is the trash's alone); its edit form
  refuses until the field is shortened. Request bodies have ceilings of their own in `src/lib/body.ts`: a new public
  POST joins `PUBLIC_POSTS`, and `test/body-limits.spec.ts` finds one that didn't.

- Barcode routing lives in `src/metadata/index.ts`: EAN-13 starting `978`/`979` → book
  providers (Open Library + Google Books merged); an ISBN-10 — nine digits and a check digit,
  which can be `X` — the same, recorded as `isbn10Upc` beside the ISBN-13 it stands for (Google
  Books' when it names one, else `isbn13Of()` derives it), so a later EAN-13 scan of the book
  is "In your catalog"; any other EAN/UPC → Discogs.
- Tags are normalized lowercase at write time; uniqueness is by exact string.
- `copies = 0` = "in the catalog, not in the physical collection" (reading-log entries,
  e.g. Goodreads imports). Not lendable; badged "Not owned" everywhere incl. share pages
  (ARCH.md §16 #13). The Holding toggle spans **only 0 and 1** — an item held in 2+ copies
  renders a plain count, and the route refuses to zero it, because `copies` round-trips
  through `/export.csv` (ARCH.md §16 #27).
- **Stocktake** (ARCH.md §16 #112) keeps nothing on the server: the walk is the device's (`public/stocktake.js`, a
  barcode and a time, the signed-in account's like held scans — `app.js` empties both together), the report one D1
  batch for at most 500 codes a request (`stocktake()`), "Move here" the bulk move. Don't add a table for it.

## State machines

- **A status column that moves declares its moves** (ARCH.md §16 #105, [state-machines.md](state-machines.md)) in
  `src/lib/lifecycles.ts`, and `src/db` takes `to`/`from` from there — never a status literal written by hand
  (`test/lifecycles.spec.ts` refuses one). A new move goes in the table first. In the browser, a request in flight
  is `aria-busy` (`public/app.js`); a script's own states live in one variable, mirrored as a `data-*` attribute.

## Reading and reviews

- Reading state lives in `reads`, one row per read (ARCH.md §16 #41), each with its reader
  (`reader_id`; NULL = a member removed since — §16 #43). `items.status`, `began_on`,
  `completed_on`, `read_count`, `rereading` and `progress_page` are the **household's** summary
  of everyone's reads: write reads and `refreshReadState()` in one batch, never those columns
  directly. Completed once anyone has finished it; a re-read — or anyone's read of a book
  someone finished — keeps it Completed (`rereading` marks it). Every Status filter — the shelf,
  share links, connection views — lists a re-read under In progress **and** Completed
  (`matchesStatus()` in src/lib/reads.ts, `statusWhere()` its SQL twin, ARCH.md §16 #64; never
  compare `items.status` to a filter by hand), and its status pill says "Re-reading". Each
  person has at most one open read of an item; "Read again", Mark as finished, Stop and Save page act on the
  signed-in person's own reads, and the edit form's status
  and dates are theirs. Pages belong to their read's reader (`reading_progress.added_by`
  follows a moved read). A finished book takes no page from you until you "Read again".
- Ratings and reviews live in `reviews`, one per member per item (§16 #43). `items.rating`
  (the average, rounded to 1–10) and `items.review` (the one written last, by `reviewed_at`)
  are their summary: write reviews and `refreshReviewState()` in one batch, never those
  columns directly. `reviewed_at` moves only when the text really changes, so a rating
  changed alone never makes an old review the household's latest; a write that can remove a
  review also carries `redateReviewActivity()`, so an older review showing again isn't news.
  Only an admin's import keeps the names a file gives reads and reviews; a member's is theirs.

## Styling

- **No inline code** (ARCH.md §16 #118). Every page is served with a Content-Security-Policy that allows this
  origin's own files and nothing inline: no `<script>` with a body, no `<style>`, no `style=""` or `on…=""`
  attribute, no `javascript:` address, no `eval`/`new Function`, nothing htmx would evaluate (`hx-on`, a `js:`
  value, an event filter in `hx-trigger`). The browser refuses these silently, so the source is checked instead:
  `test/inline-handlers.spec.ts` (can a string become script: handlers, htmx's evaluating attributes, unescaped
  markup) and `test/no-inline.spec.ts` (the rest: inline `<script>`/`<style>`, `style` attributes, who sets the
  header) fail with what to do, and `test/csp.spec.ts` holds every page to its policy. Instead:
  - a script is a file in `public/` loaded with `<script src="/name.js" defer>`, its data in `data-*` attributes;
    what must run before first paint goes in `public/boot.js` (the one script without `defer`); a new file the
    offline page needs joins `STATIC` in `public/sw.js`;
  - a handler is `addEventListener` in the script that owns the element — a confirmation is `data-confirm="…"`, a
    Print button `data-print`;
  - a style is a class in `public/app.css`. A size that is a number per item is an SVG attribute (`ProgressFill`
    in `src/views/components.tsx`: an empty `<svg>` sized by `width`/`height`) or a `data-*` attribute a selector
    matches; from a script, the CSSOM (`el.style.setProperty('--x', v)`), never `setAttribute('style', …)`;
  - the policy is set in one place — the middleware in `src/index.ts`, from `src/lib/csp.ts` — and a route never
    writes the header. A page that must load something else asks by name before it renders: `cspAllowWasm(c)` (the
    scanner's pages), `cspAllowImages(c, origins)` (a provider's cover previews — `PREVIEW_IMAGE_SOURCES` in
    `src/metadata/provider.ts`, to which a new provider adds its image host — or a connected household's covers). A
    new kind of need is a new named function in `src/lib/csp.ts` with its reason, and a test in `test/csp.spec.ts`;
    never `'unsafe-inline'`, never a nonce (share pages are cached). `public/offline.html`'s policy is in
    `public/_headers`, held to the same words by that test.
- Styling is the hand-written design system in `public/app.css` — no CSS framework. The
  visual identity is "the manuscript ledger" (ARCH.md §16 #16), grounded in Nalanda's
  Pala-era scriptorium: palm-leaf buff paper, lampblack ink, indigo working accent,
  vermilion rubrication reserved for circulation/danger, turmeric gold for ratings,
  monospace for all data (counts, ISBNs, dates, pills, accession numbers via `accNo()`),
  Eczar (vendored woff2, Latin and Devanagari subsets — Tiro Tamil behind it for Tamil headings,
  declared for Tamil's range alone, §16 #93) for page titles and brand only — a household's own
  display font goes in front of them for its language by a stylesheet of its own the layout links
  (`/fonts/<key>.<format>.css`, §16 #118), never by editing `--serif`, which `SERIF_STACK` in src/views/layout.tsx mirrors (§16 #96) — light +
  dark (lamp-lit) via `prefers-color-scheme`. The brand hangs from its vermilion
  headstroke (śirorekhā) — that rule lives in `.brand-rule` only. Extend with the
  existing tokens/components (`.pill`, `.data-table`, `.props`, `.eyebrow`) — don't add
  frameworks.
- **Filters are one button and one panel, at every width** (ARCH.md §16 #103). A page that filters a
  list puts a search box and a single **Filters** button in its toolbar — the button counts the filters
  in use — and the button opens a panel (`.toolbar-filters`, toggled by app.js through `aria-controls`
  and `aria-expanded`, folded only under `html.js`) placed after the toolbar's row in the markup. Inside
  it, each filter is a `<fieldset class="filter-group">` whose choices are in sight (`.filter-options`:
  a pill per choice with its checkbox inside) — never a dropdown inside the panel. Then any selects
  (`.filter-field`), then Apply (primary) and Clear. Offer only choices that could match, plus whatever
  is already ticked. A dropdown (`details.filter`) is for a display setting beside the toolbar, such as
  Columns, never for a filter.
- **On a phone** (ARCH.md §16 #103): at 880px and under controls are 40px with 16px text (Safari zooms
  into a field under 16px) — set by `--control-h` and `--control-text`, never per component. A table of
  items re-lays its cells as a list at 640px and under rather than scrolling sideways; a new page
  checks it has nothing wider than 320px.
- **Touch, loading and motion** (ARCH.md §16 #137, held by `test/touch-and-motion.spec.ts`): a `:hover`
  rule lives inside `@media (hover: hover) and (pointer: fine)` — a touch screen leaves `:hover` on what
  was last tapped; pressed feedback is `:active`. A full-height box is `100vh` then `100dvh`. A control
  only a script can work carries `needs-js` and is laid out from the first paint, never `hidden` until
  app.js shows it (that moves the page as it loads). A field is never wider than what holds it. Motion
  uses `--ease-out` (what enters or answers a press) or `--ease-drawer`, never `transition: all`; nothing
  a key opens animates, nothing seen on every page does, and one block has one primary button.
- **What is done comes first** (#137): on an item's page `.item-actions` — its reading or plays, then
  lending — opens the body, above the ledger's rows. A count that a page shows is a link to what it
  counted (`<Stat href>`); a control's label says what it does, and a date field what it is the date of.

## Tests

- Tests: Vitest + `@cloudflare/vitest-plugin` (runs in real workerd; `vitest-pool-workers` until
  2026-12, renamed). There is no automatic per-test isolated storage: `test/apply-migrations.ts` calls
  `reset()` and re-applies migrations before every test, and outbound `fetch` is stubbed
  by `test/fetch-mock.ts` rather than the removed `fetchMock` (ARCH.md §16 #25). Config is
  a plain Vitest config plus the `cloudflareTest()` plugin — `defineWorkersConfig` is gone.
- `npm run test:ahead` runs the suite a month and a year from now (`SHIFT_DAYS=N npm test`: both clocks move);
  the weekly CI run does it too.

## The D1 call budget

- **D1 calls per Worker invocation — design to 50, the real cap is 1,000** (ARCH.md §16 #37).
  D1's limits page says 50 on the free plan, but measured on this account the runtime allowed
  exactly 1,000 D1 calls per invocation, and a `batch()` counted as **one** call however many
  statements it held. Work handed to `waitUntil` belongs to the page's invocation. Keep 50 as
  the budget — conservative, and possibly what binds elsewhere — but a batch is one call.
  Connections' background work (feed and outbox pulls, push retries) runs through the
  budgeted handle in `src/federation/budget.ts`; tests count queries per page load with it.
