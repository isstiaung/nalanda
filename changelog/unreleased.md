## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Security

- **The login throttle can no longer be made to spend the day's database reads.** Someone with an IPv6 line — which
  has 2^64 addresses to itself — could send each login from a new address under a made-up username: neither count of
  ten ever filled, every request hashed a password and left a row, and every check read the whole table, so about
  1,800 logins in an hour would have used up D1's free reads for the day and stopped the library answering, share
  pages included. Now an IPv6 address counts by its /64 (an IPv4 address as before, and so do the counters for
  pairing codes, sign-in requests and setup); the table has an index and every check reads the same few rows however
  large it is; and the instance as a whole takes **thirty failed attempts in ten minutes**, from any addresses,
  before each new one is answered "Too many attempts" (429) unchecked (ARCH.md §16 #121).
  **What that costs:** anyone can now keep everyone from signing in *anew*, for as long as they keep sending a
  request every twenty seconds. Devices already signed in are untouched, changing your password under Account still
  works, an admin's recovery code still works, and so do invite and reset links and `npm run reset-admin`
  ([accounts runbook](../runbooks/accounts-and-access.md)).

- **Approving a device from your phone now shows you the device, and asks you to say it is yours.** Anyone can open
  a "Sign in with your phone" request and send its approve link to a member; a member talked into opening it and
  typing the two digits let that device into their account. The page already warned against that. Now it also shows
  the device that is asking — its browser and system, roughly where it is (the city Cloudflare places its network
  address in; approximate, and wrong behind a VPN, as the page says), and when it asked — next to the phone's own,
  says in words when the country or the kind of device is different, and has a box to tick, **This is my device, and
  I started this just now**, without which the number is not accepted. Leaving it unticked ends nothing: the request
  stays open. The place is kept on the request for its five minutes and nowhere after (ARCH.md §16 #122,
  [docs/privacy.md](../docs/privacy.md)).

### Upgrading

- **Migration 0068** adds two empty columns to the table of open sign-in requests, `device_pairings.place` and
  `country`. It changes no data and needs no backup; a request open across the upgrade shows "location unknown".
- **Migration 0067** adds one index, `idx_login_attempts_at`, on the table of failed sign-in attempts. It changes no
  data and needs no backup. Failed attempts already counted against an IPv6 address are counted under the old key
  and age out within the hour. The new code names that index, so sign-in needs the migration applied first — which
  `npm run deploy` and a fork's Sync fork both do, in that order.
- **Migration 0063** adds one table, `play_players` (and two indexes); it changes no existing data, so no backup is
  needed for it beyond your usual one. `npm run deploy` (or a fork's Sync fork) applies it.
- An export made after this release writes a play's players into the `plays` column
  (`2026-09-14@asha|asha*,ravi,~Guest`). Older versions of Nalanda import such a file but drop the players and credit
  that play to whoever imports it; files from older versions import here exactly as before.
- `npm run backup` now backs up `play_players` as well.
- **Migration 0064** adds one column, `site_settings.reviews_on_shares`, off. It changes no existing data and nothing
  any share link serves: the new page and feeds exist only once an admin turns them on under **Shared links**.
- **Migration 0065** adds one column, `site_settings.now_on_shares`, off, in the same way: nothing changes until an
  admin turns it on.
- **Migration 0066** adds two columns, `site_settings.year_on_shares` and `goals_on_shares`, both off, likewise. None
  of 0064–0066 needs a backup beyond your usual one, and no switch you had is changed.

### Changed

- Inside the code only: `src/db/queries.ts` (6,014 lines) is now eighteen modules in `src/db/queries/`, one per
  domain, and re-exports exactly what it did. Nothing a household sees changes (ARCH.md §16 #106).

### Fixed

- A test of bulk moves used a fixed date that aged out of a connection view's 90-day window on 2026-11-30 and has
  failed since; it now counts back from today. CI now also runs every Monday on `main`, and by hand, so a test that
  fails with the calendar is seen that week.

### Added

- **Ratings and reviews on a share link — off until you turn it on.** A new switch under **Shared links** gives every
  shelf and tag link a Ratings and reviews page (`/share/…/reviews`) and an Atom and an RSS feed, linked from its share
  page: each member's rating and review of the items inside that link, a rating alone included, newest first, with
  the day it was written. Entries are unsigned unless names are on for share pages; then each carries its writer's
  display name, or "A member". Never a username, a time of day, or when a book was read; never on a gift list. Off —
  as every instance starts, new or upgraded — the pages don't exist and share links serve exactly what they did
  (ARCH.md §16 #113).
- **Reading now on a share link — off until you turn it on.** A second switch under **Shared links** gives every shelf
  and tag link a Reading now page (`/share/…/now`): the books inside that link someone is reading at the moment, and
  below it up to twelve of its games and records in the order they were last played. A book shows how far along it
  is only while reading progress is on for share pages, and names its readers — by display name, or "A member" —
  only while names are; otherwise one line a book and nobody. Never a start date, how long a book has taken, a play's
  date or who played; never a book you don't own; no feed; never on a gift list (ARCH.md §16 #114).
- **Year in review on a share link, and reading goals on it — each off until you turn it on.** A third switch under
  **Shared links** gives every shelf and tag link a Year in review page for each year it has something for
  (`/share/…/year/2026`): the household's year counted over the items inside that link only — books finished and
  pages, a month-by-month chart, most-read authors, most-used tags, average and highest rated, the longest and
  shortest book, records spun and games played. The chart shows how many books were finished in each month, which no
  share page said before; never a day, and nothing about any one member. A pasted link previews as "Our 2026 in
  books — 42 finished". A fourth switch, which needs names on for share pages, adds each member's reading goal for
  that year — "Asha: 14 of 24" — for members with a display name only; a goal counts everything its reader finished
  that year, not just the link's books, and the page says so (ARCH.md §16 #115).
- **Who played, and who won.** A board game's play can name its players — members of the household, and guests typed
  by hand — and tick whoever won (several, for a tie or a co-op win). It is optional: **Played** is still one tap, with
  "Who played?" folded beside it, and each play has a **Players** link to fill in or fix later, which anyone in the
  household may use. A game's page shows each person's plays and wins. Players and winners are private: share pages
  still say only how many times a game was played, and nothing goes to connections. They round-trip through the
  export's `plays` column, and a deleted game's come back with it from the Trash (ARCH.md §16 #108).
- **What should we spin tonight?** (`/spin`) — the game picker's twin for records. Say what you're in the mood for —
  a format (LP, 7", CD…), a tag, a decade, something not played in a while or never played — and see the records
  that fit, in random order, or let it pick one ("Not this one" draws another). Only records in the collection with
  a copy not out on loan. Linked from the Overview and from any shelf showing records. In the app only (ARCH.md §16 #107).
- A canary test of the privacy rules (`test/privacy-canary.spec.ts`): a sentinel in every private field, then every
  share page, feed, gift list and connection endpoint searched for it, with every switch on.
