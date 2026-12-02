# §16 #115 — A share link may have Year in review pages — the household's year over the link's items, by the app's own counter — and, by a second switch, its members' reading goals by display name; both off everywhere until an admin says

**Decided:** 2026-12-02. **Amended 2026-12-02:** the owner decided reading counts a book whether or not the household owns it (e-books are catalogued Not owned). Cited as `ARCH.md §16 #115`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

The Year in review (#59) was in the app only, and reading goals (#49) went only to connections: "never on share
pages" in both decisions. **The owner approved** a public Year in review on a share link and, separately, reading
goals on it, knowing each relaxes a rule that was absolute: a share page said nothing of when anything was read, and
a goal never reached one.

**What was decided — the year pages (`site_settings.year_on_shares`):**
- **A switch of its own,** admin-only on Shared links, **off for every instance, new or upgraded** (migration 0066's
  column default, and `SITE_DEFAULTS`). Off, the routes answer as any unknown path under the token does, the listing
  has no link to them, and every other byte a link serves is what it was.
- **`/share/:token/year/:year`, and `/share/:token/year`** for the newest year the link has anything for — under the
  share router: its cache (#19), rotation, `noindex`, no link into the app, the service worker's hands off. Linked
  from the listing ("Year in review"). Not on a gift list (#53).
- **The household's year, counted over the items inside the link alone.** `shareYear()` runs the app's own
  statements (`yearStatements()` in `src/db/queries/yearreview.ts`, which `yearInReview()` now runs too) with one
  condition more on the items — `i.id IN (…)` over `itemIdsSql()`, which is `itemFilterWhere()` with the link's
  `shareFilters()`, the listing's own filter, turned into text with its binds numbered — and nobody as the member.
  One counter: a test holds a link's figures equal to the app's household column when the link holds everything.
  So no figure can name a title the link doesn't already expose.
- **Reading counts a book owned or not,** exactly as the app's own page counts it — the owner's decision: e-books
  are catalogued Not owned (`copies = 0`), and a book read is a book read. Every reading figure takes them: finished,
  pages, the chart, authors, tags, ratings, longest and shortest. The link's own filters still decide what is inside
  it, so a link captured as owned-only counts only owned books. A Not owned item's **own** share page still claims
  no read (#13): that is `toPublicItem()`'s rule and it is unchanged — the year page names such a book as finished
  that year, its own page does not say it was read. Plays count whatever the holding too (#54).
- **What it shows:** books finished and pages read (and how many had no length); the month-by-month chart, with its
  table for a screen reader; most-read authors; most-used tags — the tags of the link's own items, which their share
  pages already show, as text; the average rating given and the highest rated; the longest and the shortest book,
  **each a title and a page count**; records spun and games played with the most played. Every title links to its
  item's share page.
- **What it leaves out:** the "You" column and anything per member; the **fastest read** — it is two dates — which
  is not even queried; the count of undated finishes; how many members there are.
- **The chart is the publication.** How many books were finished in each month is the nearest a share page comes to
  saying when anything was read, and it is what this switch is for; the switch's text says so. Never a day, never a
  title against a month. A book named as highest rated, longest or shortest was finished in that year — also said;
  and in a year with a single finish inside the link, the one bar and the one title are the same book.
- **The average rating is shown without how many ratings made it.** The app's page says "from 3 ratings"; on a
  share link, with names off, nothing else says how many people rate, so the count stays in the app.
- **Only years with something inside the link exist.** The year links list them (`yearsWithData()` — #59's and
  #68's `YEARS_WITH_DATA`, which with `YEAR_FINISHES` and `YEAR_RATED` became a function of that one condition —
  narrowed the same way); `/year/<a year with nothing>` — next year, this year on 1 January, 0999 — is a 404, so
  the cache never holds a page per number someone tried. The pages never ask what today is (#69 has no device to ask on a cached
  public page): `/year` is the newest year with data, so on 1 January it is still last year's until the first
  finish or play of the new one, and a link with nothing dated says so on that page.
- **A card where it is pasted** (#71): `og:title` "Our 2026 in books — 42 finished" (or "…in records and games"
  for a year of plays alone), the link's name beneath, the year's own URL. No picture: none is generated (#38).
- **Cost:** two D1 calls for a year's page — the link's row with the switches, then one batch of eight statements
  (nine with goals); three at `/year`, which first asks which years there are. Every count reads the link's years
  too, and the isolate keeps them by token beside the page counts (#19 — aged, capped and emptied with the cache):
  after that, a year the link doesn't have is the unknown-path 404 for the link's row alone, never another batch.
  A 404 is never cached, so before this any year a link's holder typed cost the whole count, every time; and `/year`
  with the list known is two calls.

**What was decided — reading goals (`site_settings.goals_on_shares`):**
- **A second switch,** off for every instance, shown greyed out on Shared links while names are off. It takes effect
  only while `year_on_shares` and `names_on_shares` are both on — a goal is always signed — and only on a link that
  can hold books (no media type captured, or books), as a goal goes only to a connection's views that can (#49).
- **On the year's page, each goal set for that year by a member with a display name:** "Asha: 14 of 24". **Never a
  member without one** — not "A member": the statement joins `users` and requires a display name — and never a
  username.
- **Counted by `goalCountSql()`, exactly as the app counts:** every book the member finished that year, on any
  shelf, owned or not. **This is the one figure on the page not scoped to the link** — a goal is about a person's
  year, and a count cut to one link's books would contradict the member's own goal page. The switch's text and a
  note beside the goals both say so.
- A rename, a removal (a member's goals go with them, #49) and either switch take effect at the next uncached
  render: names are read when serving, never stored on the page's data.

**The cache** behaves as for every switch on Shared links (#113): the admin's Save empties the handling isolate's
cache; others catch up within the hour.

**Amends:** #59's "never on share pages" and #49's "reading goals never reach a share page" now read "only by these
switches, and then only this".

**What it rules out:** any per-member reading figure but a goal; the fastest read; a goal for a member without a
display name; goals while names are off; a generated image; a year page for a year with nothing inside the link;
either on a gift list; starting a new instance with either on.

`test/share-year.spec.ts` holds it: off on a new and an upgraded instance; 404s with the unknown-path body and
every other page byte for byte; the figures, a not-owned book among them, and nothing outside the link; no name, no date, no
fastest read; the card; this year worked out at run time, and 1 January; the app's counter and the link's agreeing;
the D1 calls, and none for a year the link is known not to have; goals under every combination of the three switches, a rename, a removal, a games-only link; the
admin-only switches. `test/privacy-canary.spec.ts` crawls the pages with the switches off and on.
