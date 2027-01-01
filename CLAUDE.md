# CLAUDE.md

## Project
**Nalanda** — self-hosted, libib-style library manager for a household: **books, board games, vinyl**, added
by barcode (books/vinyl) or name search (games, BGG), metadata + covers auto-filled; tags, loans, read-only
share links, CSV import/export. Admin + family members. **$0/month hosting is a hard requirement.**

[ARCH.md](ARCH.md) is the source of truth for architecture; read it before structural changes. Its §16 indexes
[docs/decisions/](docs/decisions/), one file a decision, cited "ARCH.md §16 #N" (here #N): a decision adds a
file + index row, a change amends its file. This manual gives each rule a line pointing to its long form in
docs/privacy.md, docs/conventions.md, docs/layout.md or a decision — read that before changing what it covers.

MIT. [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), [THIRD-PARTY.md](THIRD-PARTY.md).
Deployment: [runbooks/deploy.md](runbooks/deploy.md) — never assume a deployment's shape from this file.

## Stack (settled — don't re-litigate without updating ARCH.md)
Long form: docs/conventions.md#stack-and-platform, #styling, #tests.
- TypeScript on Workers; Hono + `hono/jsx` SSR, htmx partials. No SPA, no React, no client bundler (§17).
- D1 + **Drizzle**: `src/db/schema.ts` → `drizzle-kit generate` → `migrations/`, applied by **wrangler**
  alone; FTS5 + its triggers are hand-written `--custom` migrations.
- R2 for covers. Providers behind `src/metadata/provider.ts`: Open Library + Google Books, BGG (name search
  only, `BGG_TOKEN`), Discogs (barcodes, `DISCOGS_TOKEN`).
- A record's cover comes only from the Cover Art Archive (`recordCover()`) — **never a Discogs image**;
  `fetchCover()` refuses discogs.com on every path (§16 #67), and Apple's (#134: never ask iTunes).
- Books carry `<BookCredit>` (Google Books + Open Library, `bookCredit()`); Google's logo only beside Add's book
  results, never on a page with another provider's logo; a share page's link never uses the ISBN (#134).
- Styling: `public/app.css`, "the manuscript ledger" (§16 #16), no framework; extend `.pill`, `.data-table`,
  `.props`, `.eyebrow`. Vermilion only for danger/circulation + `.brand-rule`; mono data; Eczar titles/brand.
- htmx, ZXing-WASM: pinned devDeps → `public/vendor/` by `scripts/vendor.mjs`; never a CDN, never bundled.
- Tests: Vitest in workerd; `test/apply-migrations.ts` re-migrates per test, `test/fetch-mock.ts` stubs (#25).
- Runtime deps: `hono`, `drizzle-orm`, `fast-xml-parser` only; another needs a strong reason.

## Hard constraints (Cloudflare free tier)
Long form: docs/conventions.md#stack-and-platform, #the-d1-call-budget.
- Free plans only (Workers, D1, R2): never paid CF features (Images, Queues, paid DOs), never AWS.
- **10 ms CPU a request**: no server-side image work or bulk parsing — CSV parsed in the browser, export
  fetched 250 items a request (§16 #38); 1,000 loans end a page and an import batch (§16 #57).
- **D1: design to 50 calls, cap 1,000; a `batch()` is one** (§16 #37). `waitUntil` counts to its page;
  connections' background work uses `src/federation/budget.ts`; tests count queries per page load.
- WebCrypto PBKDF2 only (100k iterations); never bcrypt/argon2 packages.
- Not Node: no `fs`/`net`/native modules, no `nodejs_compat` — fetch, WebCrypto, Web Streams.
- Every user-visible field round-trips via `/export.csv` (export + import); goals aside, in backups (#49).

## Privacy invariants
Hard rules, in full (code, reason) in docs/privacy.md — read its section before changing what a surface shows.
Tags name its sections: [share] Share pages and published views · [gift] Gift lists · [names] Names outside
the app · [goals] Reading goals · [conn] Connections · [rec] Recommendations · [copy] What describes this
household's copy · [paper] On paper · [pair] Signing in a device · [kosync] KOReader's · [covers] Covers….
`test/privacy-canary.spec.ts`: a new private column adds its sentinel, a new outside surface its crawl.
- **Share pages** (`/share/:token`, `noindex`) render only `toPublicItem()` (`src/lib/share.ts`); check
  ARCH.md §9 before adding a field. [share]
- Never on them: `notes`, `location` (never a whitelist key), loans, `copies`, condition, money, `added_by`,
  usernames, reads, their dates or readers, app links, anything per member — save by switches below. [share]
- Their language is the **household's**, never `users.locale`; only their own strings translate (#93). [share]
- Derived values only: `inCollection`; `readCount` from two; `playCount` (no date, logger, players, winner,
  #108); series on the item page (no gaps or next up); unsigned household rating + latest review. [share]
- Progress only with `progress_on_shares`, for a book read now. A Not owned item claims no read. [share]
- Pages a link has by its own switch — **off for every instance, new or upgraded**; off, 404 like an unknown
  path, no other byte changes; never on a gift list, never a username: [share]
  - **Ratings and reviews** + feeds (`/reviews`, `reviews_on_shares`, #113): `shareReviews()` in the link;
    the review's day only (no time, no read's date); signed only with `names_on_shares`.
  - **Reading now** (`/now`, `now_on_shares`, #114): open reads (not `items.status`); a page only with
    `progress_on_shares`, owned; readers only with names on; plays as titles; no dates, counts or feed.
  - **Year in review** (`/year`, `year_on_shares`, #115): `shareYear()` = `yearStatements()` + `itemIdsSql()`,
    never a second counter; finishes per month only; no member's figure or name (goals aside).
- **Palette** (`GET /palette`, #111) searches notes and `location`: behind the session middleware, never
  under `/share/*`; rows never show what matched; pages from `navPages()`. [share]
- **Search engines** (#135): every Worker answer sends `X-Robots-Tag: noindex` (`src/index.ts`), never a layout tag;
  only the demo's front page is listable (`listed()`/`unlisted()` in `scripts/demo-static.mjs`). [share]
- Never capture **"Read by"** (`ReaderFilter`, outside `ItemFilters`) or `q` in a share or view. [share]
- Share tokens: random 128-bit, one per view; `itemMatchesShare()` ≡ `shareFilters()` (`matchesStatus()`);
  publish/rotate/remove + `/shares` admin-only; "Shared" = filterless link; cached 1 h. [share]
- **Names outside the app**: display name only, never a username, only while `names_on_shares`/
  `names_to_connections` is on; an upgrade flips neither; both off, no byte changes. [names]
- Resolve names when serving: `member_activity` points at a read, review, page or goal, never a person;
  recorded as it happens, never backfilled or dated by a read; renames, removals, moves re-key. [names]
- Comments, borrow requests, recommendations are signed `outwardName()` — never the username. [names]
- **Goals**: shares only with `goals_on_shares` + `year_on_shares` + names, on a books link's Year, named
  members only; connections only with `goals_to_connections` + names, no `item`; `goalCountSql()`. [goals]
- **Gift lists** render only `toGiftItem()`; "A want list" or the display name; never count to a shelf's
  visibility; the twins agree on `wantedBy`; gone in `deleteUser()`'s batch. [gift]
- **"Wanted"**: a boolean, only when asked and while not owned — never whose, never a count. [gift]
- **Purchase links**: pasted, never generated; public only on gift lists; `checkPurchaseLink()` in and out;
  `target="_blank" rel="noopener noreferrer"`. [gift]
- **Condition** never published, never a grade in `details`; imports drop off-scale grades; connections get
  the pressing's plain values, no tracklist. [copy]
- **Money never published** (no whitelist key, never in `details`, `MONEY_DETAIL_KEYS`), never a float
  (`parseMoney()`, `CAST(sum(…) AS TEXT)`, `formatMoney()`); never add two currencies. [copy]
- **Printed pages** (#110): signed-in only; a card is `toCatalogueCard()`, `location` its one private field;
  a bookplate's line escaped, never stored. [paper]
- **Custom fields** (`items.custom`, never `details`): private unless its share switch is on — then the item
  page only, by name; never to connections; exported by name (#95). [share]
- An import's unknown column becomes a custom field (switch off, admin's import, within ten) or is skipped and
  named; `details` takes only a mapper's `*_FACTS` (#119). [share]
- **Connections** see only `toConnectionItem()`, inside a view: availability a boolean, reads a count; In
  progress = live reading (`readingInView()`); triggers only while a view exists; `import_in_progress`. [conn]
- **`/federation/find`** (#129) matches titles only, never the search index; ask only on a member's press. [conn]
- **Recommendations**: only `toRecommendedItem()` (no username, ISBN, barcode), inside a view, to a peer that
  `accepts` `Recommend` (`ACCEPTS`, `peerAccepts()`); want/dismiss never sent back; covers sandboxed. [rec]
- **KOReader** (`/kosync`, #116): own username + key, never a cookie; Origin check skipped by path; writes only
  the owner's open read; devices private; fails in `kosync_attempts`; a GET counts nothing. [kosync]
- **Reminders** (#130): the push is empty; `sw.js` asks `/reminders/due` with the session, stores nothing; the hourly
  cron (`src/reminders.ts`) is the only background job, `pushEndpoint()` the only addresses. [covers]
- Pairing's rough place (#122) stays on the pairing row as untrusted text. [pair]
- Peer strings: escaped text only, never in an inline handler; a thread shows only to its two households. [conn]
- `/covers/:key`, `/fonts/:key` (#96) public by design: random UUIDs, never enumerable or derived; a font
  stylesheet (#118) takes only the checked key and format. [covers]
- Discogs' credit: `discogsLink()` decides (never on a hand-typed record), href from a numeric release id;
  never `nofollow`. [copy]
- **The service worker stores no page or API answer** (only `STATIC`; bump `VERSION`), leaves `/share/*` alone;
  held scans (#94): barcode + time, the signed-in account's (`scanOwner`). [covers]
- Behind the session middleware everything is `no-store`; logout sends `Clear-Site-Data: "cache"`; never
  `no-store` on `/share/*`. [covers]

## Commands
```
npm run dev                # wrangler dev: local D1 (a real SQLite file) + R2, offline
npm run dev:demo           # same on :8788, own --persist-to state (screenshots)
npm run seed:demo          # fills that demo instance over HTTP; refuses a non-empty one
npm test                   # vitest inside workerd
npm run test:ahead         # the suite a month and a year ahead (SHIFT_DAYS=N npm test); weekly CI too
npm run typecheck          # tsc --noEmit
npm run lint               # jsx-a11y (strict) over src/**/*.tsx + no-restricted-syntax (hono's `autofocus`,
                           # hx-* off forms/buttons/links) — no other rules
npm run a11y               # axe WCAG 2.2 A/AA: every page, both themes, 1280 + 390, htmx swaps, keyboard;
                           # own servers 127.0.0.1:8817/:8819, temp state — never 8787, your dev DB, Discogs
                           # or BGG (ARCH.md §18); `npx playwright install chromium` once
npm run db:generate        # drizzle-kit generate: schema.ts → migrations/*.sql
npm run db:migrate         # wrangler d1 migrations apply DB --local (the binding, whatever the db's name)
npm run db:migrate:remote  # same, against production (via wrangler:remote)
npm run wrangler:remote -- <args>  # any wrangler command against production D1 (real id → temp config)
npm run deploy             # D1_DATABASE_ID from the env or gitignored .deploy.env, never in the repo (a fork finds/
                           # creates `nalanda` by name); migrates, deploys. With .deploy.env: only main's tip or a
                           # release, clean, checks passed (#133); `-- --check` asks that and stops. WORKERS_DEV=off
                           # there: no workers.dev or preview address (#136)
npm run backup             # per-table data-only → backups/remote-<date>/ (D1 can't dump FTS5; schema from
                           # migrations/ — backup runbook), then new covers + fonts → backups/objects/ (#127)
npm run backup:local       # same, for the local dev database
npm run restore:objects    # those files back into the bucket; asks first (--local for dev)
npm run backfill:remote -- <step>  # covers + descriptions: rehearse|export|enrich|upload|apply|status;
                                   # apply wants a backup < 12 h old (runbook)
npm run record-covers:remote -- <step>  # one-off: Discogs-stored record covers → the Cover Art Archive's,
                                        # or dropped; same steps (runbooks/record-covers.md, #67)
npm run vendor             # re-copy vendored assets after bumping htmx/zxing/font versions
npm run federation:keygen  # Ed25519 identity → FEDERATION_PRIVATE_KEY, printed once, never on disk
npm run push:keygen        # P-256 key for reminders → PUSH_PRIVATE_KEY, printed once, never on disk (#130)
npm run reset-admin -- <admin> --url=https://…  # a locked-out admin's one-time reset link (#100);
                                                # changes nothing until used; --local for the dev database
```

## Layout
File by file, these rules in full: [docs/layout.md](docs/layout.md).
- `src/index.ts`: route order matters — public (share, covers, fonts, auth), `requireAuth`, protected;
  Origin-check CSRF on mutations.
- `src/db/` alone touches D1; `queries.ts` re-exports `src/db/queries/` by domain (#106) — import only it.
  `src/metadata/` alone calls external APIs; `src/lib/covers.ts` + `fonts.ts` alone touch R2.
- `src/routes/share.tsx` = public share pages, `shares.tsx` = admin management — don't confuse them.
  Whitelists: `src/lib/share.ts` (public), `src/federation/items.ts` (connections).
- `migrations/` append-only; `changelog/` per release + `unreleased.md`, indexed by CHANGELOG.md.
- `.github/`: CI has no secrets, never `pull_request_target`; release never deploys. `docs/screenshots/`
  from seeded demo data only. Update `runbooks/` when ops procedures change.

## Conventions
Long forms in [docs/conventions.md](docs/conventions.md): `#…` names the section, else the bullet's bold lead.
- **Commit after every feature or architectural unit**, conventional messages; never batch unrelated
  changes; push only when asked. #commits-and-releases
- **Releases** (#42): SemVer; PRs add to `changelog/unreleased.md`; the release commit bumps the version +
  `src/version.ts`, renames the changelog, fills **Upgrading**; tag main after merge. #commits-and-releases
- One handler, two renders: full page, or a partial on `HX-Request`. #requests-rendering-and-accessibility
- Today is the device's (#69): `todayOf(c)`, never `new Date()` or `date('now')`. #requests-rendering-…
- Accessibility (ARCH.md §18): WCAG 2.2 AA both themes; `hx-*` only on forms, buttons, links; labels;
  `role="alert"` + `invalid()`; never colour alone; join `scripts/a11y.mjs`. #requests-rendering-…
- **Touch, loading, motion** (#137, `test/touch-and-motion.spec.ts`): `:hover` only under `(hover: hover) and (pointer: fine)`;
  `needs-js`, never `hidden` until app.js; `--ease-out`/`--ease-drawer`; an item page's actions first; a count links. #styling
- **No inline code** (#118): no inline script/style, `style=`, `on…=`, `javascript:`, `eval`, `hx-on`; CSP
  only from `src/lib/csp.ts` (`cspAllowWasm`/`Images`), never `'unsafe-inline'` or a nonce. #styling
- Mutations are POSTs; CSRF = `SameSite=Lax` + Origin; **a GET never writes** (#120) — `<ShownPost>`;
  cookies `Secure` only on https. #requests-rendering-and-accessibility
- A write and what depends on it are **one batch** (#39); nothing after may fail the request. #writes-…
- Auth (ARCH.md §8): `admin`/`member`, no matrix; one-time links (#97); sessions bind `accountIdentity()` +
  `session_generation` (#70, #98); pairing #99/#122; recovery #100; passkeys #131 (`src/lib/webauthn.ts`, no package, the generation ends them); throttle #121. #writes-accounts-…
- **Migrations**: never hand-edit generated or applied ones; **additive only** from 0063 (#102,
  `test/migrations-additive.spec.ts`).
- Barcodes routed in `src/metadata/index.ts` (978/979, ISBN-10 → books; else Discogs); tags lowercased at
  write, unique by exact string. #catalogue-data
- Reads/reviews per member; `items` summaries only via `refreshReadState()`/`refreshReviewState()`; status
  only via `matchesStatus()`/`statusWhere()`. #reading-and-reviews
- **State machines** (#105): moves in `src/lib/lifecycles.ts`, no status literal; browser: one var + `data-*`.
- **Field lengths** (#123): `src/lib/limits.ts`, code points; refuse, never cut stored text; public POSTs
  join `PUBLIC_POSTS`. #catalogue-data
- Members change only their own reads, pages, review; admins anyone's, and alone move them: route 403 *and*
  `Actor` guard. #writes-accounts-and-permissions
- **Strings** (#93): every covered string a key in `src/i18n/strings.ts`, full `hi.ts`/`ta.ts`; never item
  data or names; never raw HTML or an inline handler; no extra D1 call. #interface-strings
- **Stocktake** (#112) keeps nothing on the server — no table for it. #catalogue-data
- `copies = 0` = not owned: not lendable, "Not owned" everywhere; Holding toggles 0↔1; never zero 2+
  (#13, #27). #catalogue-data

## Ops guardrails
- Develop against local D1; `--remote` only for deploy, migrate, backup, `backfill:`/`record-covers:remote`.
- Any destructive remote operation (dropping data, hand-run `wrangler d1 execute --remote`) needs a fresh
  `npm run backup` first.
- Secrets (`SESSION_SECRET`, `DISCOGS_TOKEN`, `BGG_TOKEN`, optional `GOOGLE_BOOKS_KEY`, `PUSH_PRIVATE_KEY`, `HOME_SHARE_TOKEN`
  #21) via `wrangler secret put` — never in code, `wrangler.jsonc` or git; locally `.dev.vars` (gitignored).
- **`FEDERATION_PRIVATE_KEY`**: the instance's identity, never in git or D1 (lost = reconnect everyone);
  unset, connections 404. A **restored copy** sets `FEDERATION_OFFLINE=1` before its first page (#92).
- **No Cloudflare resource ids in the repo** (#24): no `database_id`, deploys supply `D1_DATABASE_ID`;
  never change the all-zero `preview_database_id` (#20).
- **This repository's own library deploys from the owner's machine** (#133), never Workers Builds: its public checks link to the
  account by id. `main` is the only long-lived branch: forks sync and deploy it, so it takes checked pull requests only.
- **Cloudflare Access is a host's choice** (#136, runbooks/cloudflare-access.md): no app code or setting knows of it; a file
  share pages load joins that runbook's open list (`test/access-open-paths.spec.ts`).
- A fork (#101) builds via `scripts/workers-build.mjs`; any publish but `npm run deploy` is refused —
  never a plain `wrangler deploy`. `SESSION_SECRET` starts empty; the old sample value is refused.
- Keep this file, docs/ and ARCH.md current as commands and decisions evolve.
