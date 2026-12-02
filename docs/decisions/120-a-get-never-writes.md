# §16 #120 — A GET never writes: the four pages that did now ask with a POST, and a test crawls every GET route for a write

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #120`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

SECURITY.md has always said that all mutations are POSTs and that "a state-changing GET would itself be a
bug". Four signed-in GETs wrote all the same: `/notifications` marked itself seen and pruned,
`/feed` marked itself seen, `/trash` purged what was past its thirty days, and `/pair/scan/status` — the new
device's poll — claimed an approved pairing and made the session. None was exploitable: a `SameSite=Lax`
cookie is not sent with a cross-site subresource, and a cross-site top-level navigation could at worst mark a
badge read. A security review on 2026-12-02 listed them, and **the owner chose to honour the rule literally**
rather than describe its exceptions: the writes move to POSTs, which the Origin check covers, and a test
holds the line from now on.

**What was decided:**
- **Notifications and Feed render, and write nothing.** Each page carries the mark it was rendered with in a
  small form (`form[data-shown-post]`: the newest notification's id; the newest stored feed entry's id and the
  count of removed entries it said), and `public/shown.js` — a plain file, loaded like the others — sends that
  form as **one** same-origin POST once the page is first visible (a tab opened in the background waits until
  it is looked at). `POST /notifications/seen` marks up to that id, prunes notifications past six months and
  answers the unread counts, all in one D1 batch. With nothing unread the Notifications page carries the form
  only while some notification is past its six months (read in the watermark's own statement), with the mark as it
  stands, so the POST moves nothing and prunes — a quiet household keeps nothing longer than the page says;
  `POST /feed/seen` marks up to that entry, clears the removed
  count only if it still says what the page said, answers the counts — one batch — and then starts the pull.
  Both clamp the mark to the newest row there is, so a posted number can never hide what arrives later, and a
  notification or entry that lands after the render stays unread. The script sets the sidebar's and the phone
  bar's badges from the answer, with their labels in the page's language.
- **Without JavaScript nothing is marked seen by itself** — accepted — and the same form has a button inside
  `<noscript>`: "Mark all as read" on Notifications, "Mark all as read and check for new" on Feed. Its POST
  answers a 303 back to the page.
- **The pull of connections' news starts from a POST too.** The crawl found it: opening Feed, Loans, Borrowed
  or Recommended started `refreshInBackground()` after the response — outboxes pulled, due feeds fetched,
  retention applied, a dozen statements across six tables, all from a GET. Feed's rides on `POST /feed/seen`;
  the other three carry a form for `POST /feed/pull`, sent by the same script (button without JavaScript:
  "Check connected households for news"). The budget the pull runs in is unchanged (#37): it belongs to the
  POST's invocation now. A copy that is offline (#92) carries no pull form.
- **Feed's "N entries were removed" notice** was read-and-cleared by the GET (`takeRemovedCount()`); it is read
  by the GET (`feedHead()`) and cleared by the POST.
- **The Trash lists; it does not purge.** `listTrash()` leaves out rows past `TRASH_DAYS` (they could not be
  restored anyway), and such a row goes — with its cover's object in R2 — in the next write that already
  swept: any delete (`trashItems()`, a shelf's delete; their routes delete the purged covers' objects), and now
  either button on the Trash page (`discardTrash()` purges in its batch; a restore purges after its own, never
  able to fail the request). `asWriter()` still empties an expired row's snapshot on every item write (#74), so
  the private part never outlives its thirty days; what can linger until the next delete is the title line and
  the cover object, whose key is random and unlisted.
- **The pairing poll is a POST** — `POST /pair/scan/status`, sent by htmx every two seconds from the waiting
  form, as it was sent as a GET. It is a public route, before any session: its guard is what the GET's was —
  only the device holding the request's poll secret (256 random bits, kept as a hash) in its `HttpOnly`,
  `SameSite=Lax`, `/pair`-scoped cookie is answered; the claim is one batch that deletes the row it reads, so it
  happens once; making a request is what the scan throttle counts — **plus** the Origin check, which runs
  before every route, public ones included. A GET of that address is no route. Without JavaScript the waiting
  form has a **Continue** button (the same POST): approve on the phone, press it. The older "scanning needs
  JavaScript" note is gone.
- **The guard: `test/get-never-writes.spec.ts`.** It reads every GET route off the Hono app's own route table —
  so a new route joins by being registered; one with a parameter must be given realistic ids in the test's
  `addresses()`, or the test fails — and asks each one signed out, as a member, as an admin, with an API token
  where it is an API route, and by a signed peer where it is a federation route, against a furnished household
  (share and gift links with every switch on, a connection and a followed view with news waiting, a trash row
  past its days, pairings waiting and approved). D1 is wrapped (`test/d1-watch.ts`, the wrapping `budgeted()` and
  the query-cost spec already use, keeping each statement's SQL): an `INSERT`, `UPDATE`, `DELETE` or `REPLACE`,
  alone or in a batch, in the request or in what it left for `waitUntil`, fails the test with the route named.
  **HEAD and OPTIONS** are asked the same way (Hono serves a HEAD from the GET's handler). It also checks that
  every route gave somebody an answer, and runs once more against an instance nobody has set up.
- **One named exception: a device session slides.** The session middleware moves a signed-in device's
  `sessions.last_seen_at`, at most once a day, in the batch that reads the account (#98) — for every method,
  GET included, because that is what keeps a session someone uses alive for its thirty days, and a session
  that only ever reads would otherwise expire under its reader. It changes one row, the asker's own device's,
  to "seen today"; nobody else can cause it and nothing can be made of it. It is listed in the test by its
  SQL, with this reason, and in SECURITY.md; nothing else is.

**What it costs.** One more request for each visit to Feed, Loans, Borrowed or Recommended, and for each visit
to Notifications that has something unread: on the free plan's 100,000 requests a day, noise at household
scale. Each such POST is the session's batch, one read of the connection settings, and one batch of its own
(Notifications: no settings read) — two or three D1 calls — before the pull, whose calls are the ones the GET
used to spend. The GETs themselves got cheaper by the call each used to write with. The pairing poll costs
what it did.

**The share-page cache stays warm.** Any successful POST by a signed-in session clears this isolate's cache of
share pages (#19), coarsely. The three "shown" POSTs are named as the exception in `src/index.ts`
(`SHOWN_POSTS`): they move the asker's own read marks, prune notifications and start the pull — the tables
the federation inbox writes, none of which a share page reads — and they ran from GETs, which cleared
nothing. Without that, every visit to Feed or Loans would have every share page rendered afresh.

**What it rules out:** a GET handler that calls anything that writes, "just housekeeping" included — a sweep
belongs to a POST that already writes; a new exception without a name, a reason and a line in SECURITY.md;
marking things seen from the server on a no-JavaScript visit (a `<meta refresh>` or an image beacon would be
a GET that writes by another name).

**Left as it was, and why:** nothing else the crawl found wrote. Share pages, feeds, the API, the federation
GETs a peer signs, the login, join, pair and recover pages, `/setup` on a new instance, the export, lookups
and the pages that read from a connected household all ran without a write. Covers and fonts are read from
R2 and never touched D1.

Touches §8 (CSRF: the rule now holds), #36 (notifications' read state), #74 (the trash's purge), #98 (the
slide, named), #99 (the poll's method). Tests: `test/get-never-writes.spec.ts` (the crawl),
`test/shown-post.spec.ts` (what each GET leaves alone and each POST does, one batch each, the clamp, the
no-JavaScript path, another site's POST refused), `test/trash.spec.ts` (an expired row is unlisted, survives
a GET with its cover, and goes with the next delete or either button), `test/device-pairing.spec.ts` (a GET
claims nothing, a cross-site POST is refused, Continue is the same POST).
