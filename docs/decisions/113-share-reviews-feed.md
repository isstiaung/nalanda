# §16 #113 — A share link may have a Ratings and reviews page and feeds: each member's rating and review of its items, dated by the day written — a switch, off everywhere until an admin says

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #113`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

A share link's feed (#86) carries additions only: a finish needs a date, and no public page carries one. What the
household *thought* of its books had no feed at all — the item page shows the average and the latest review (#43),
and each member's only with names on (#45). **The owner approved** a feed of ratings and reviews on a share link,
knowing it relaxes two rules that were absolute: a share page carried nothing per member while names were off, and
no date but an item's addition. The owner's two decisions inside it: a rating with no words is an entry, and the day
is shown.

**What was decided:**
- **A switch of its own, `site_settings.reviews_on_shares`,** admin-only on Shared links, beside the progress and
  names switches. **Off for every instance, new or upgraded** (migration 0064's column default, and
  `SITE_DEFAULTS`): unlike names (#49), a new instance does not start with it on. Off, nothing exists: the routes
  answer as any unknown path under the token does (the same bytes), the listing carries no link and no
  `rel="alternate"` to them, and every other page and feed is byte for byte what it was.
- **Three routes under the share router,** so the page cache (#19), rotation, `noindex` and the service worker's
  hands-off rule hold as for every share page: `/share/:token/reviews` (twenty a page, `?page=`),
  `/share/:token/reviews.atom` and `/share/:token/reviews.rss` (the twenty newest, written by `src/lib/feeds.ts`).
  With the switch on the listing links to the page ("Ratings and reviews") and names both feeds in its head.
- **Scoped to the one link.** `shareReviews()` joins `reviews` to items through `itemFilterWhere()` with the link's
  `shareFilters()` — the listing's own filter — so an entry is only ever about an item the link already exposes. A
  review removed, or an item that left the link, is gone at the next uncached render. **Not on a gift list** (#53):
  those routes 404.
- **One entry per row of `reviews`** with a rating or words, newest first. It shows the item through
  `toPublicItem()` (title, creators, cover, "Not owned" — a not-owned item's rating and review are public on its own
  page already), the member's rating and words, and **the day it is dated by**: the day its words were last written
  (`reviewed_at`), or for a rating alone the day the rating was given (`rated_at`). These are the review's own
  times — set when it is written, or when an import brings it in — never a read's date. The time of day is never
  served (`ledgerDate()`, `rfc3339()` without the time).
- **Signed only while `names_on_shares` is on:** the display name, or "A member" for a member without one or since
  removed, exactly as a shared item's page signs its reviews (#45). With names off an entry is unsigned and no name
  is read from the database at all. Never a username.
- **Entry ids are the review's own:** `<the page's address>#review-<id>`, so a display name changing, names being
  switched, or the review being edited leaves it the same entry in a reader. An entry links to the item's share page.
- **Cost:** two D1 calls a page or feed — the link's row, which now brings the whole settings row in the statement
  that already read its language, then one batch of the entries and their count. The listing costs what it did.
- **The cache** is the share router's: an admin's Save on Shared links is a successful POST, which empties the
  handling isolate's cache as it does for the progress and names switches; other isolates serve what they hold for
  up to an hour. A feed reader keeps what it fetched — the switch's text says so.

**What it publishes that nothing did before**, and the switch's text says: with names off, that the household's
rating is made of several people's (unsigned entries), each one's words rather than only the latest, and the day
each was written. A review row's id is in the entry id; item ids were public already.

**What it rules out:** the page or feeds on a gift list; a time of day; a read, a finish, progress or a goal on
them; names while `names_on_shares` is off; a feed of the whole household across links; starting a new instance
with it on.

`test/share-reviews.spec.ts` holds it: off on a new and an upgraded instance; the routes 404 with the unknown-path
body and the other pages byte for byte, the listing differing by exactly its link and two alternates; entries, order,
days and no times; unsigned and signed; stable ids; twenty a feed and a page; removal; two D1 calls; the admin-only
switch and the cache. `test/privacy-canary.spec.ts` crawls with the switch off and on.
