# §16 #116 — KOReader's progress sync: Nalanda answers as a kosync server under `/kosync`, so the page a member reaches in an e-book moves their own open read

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #116`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

KOReader is free reading software for Kobo, Kindle and PocketBook e-readers and for Android. Its **Progress sync**
plugin talks to a "kosync" server (the reference is koreader/koreader-sync-server) to keep a book's place in step
between devices. Kindle's and Kobo's own reading software can't do this. Nalanda now answers as such a server, so the
page a member reaches moves their read here without typing a page number.

**What was decided:**
- **One public prefix, `/kosync`**, mounted before the session middleware like the read-only API (#88). Every
  request authenticates itself with `x-auth-user` and `x-auth-key`; a session cookie signs nobody in there and
  nothing there reads one. Anything under the prefix that is not a route is a JSON 404, so no request there ever
  reaches the session middleware (`src/routes/kosync.ts`).
- **Registration through the protocol is refused, always** (`POST /kosync/users/create` → 402, the body unread). A
  member adds a **KOReader device** on Account: Nalanda generates a sync username (10 characters, ~49 bits, unique,
  not secret) and a password (20 characters, ~99 bits) from a lower-case alphabet without look-alikes, because they
  are typed on an e-reader's keyboard; shows them once with the server address and three steps; keeps neither.
- **What is kept is the SHA-256 of the MD5.** KOReader sends the MD5 hex of the typed password as `x-auth-key`;
  Nalanda stores `SHA-256(lower-case MD5 hex)` in `kosync_devices.key_hash` and looks the device up by username
  *and* that hash. The password is a 99-bit random secret, so one fast hash is enough — PBKDF2 (§8) exists to slow
  guessing at a human's password, and would spend the 10 ms a sync has on every page turn for nothing. A key that is
  not 32 hex digits hashes to `''`, which no row holds. A device is bound to `accountIdentity()` — the user's id *and*
  `session_key` (#56) — not to the session generation (#70): a password change or "Sign out other devices" leaves an
  e-reader syncing, since all it can do is move its owner's page — so does a temporary password, which limits a
  *session* (§8), not a device the member made before it; **Revoke**, or removing the member
  (`deleteUser()`'s batch), ends it. At most ten a member; a name of 40 characters, cleaned as a display name is
  (control and bidi characters out, cut by code points, never mid-surrogate).
- **What a device can do, and nothing else:** keep its owner's place in a file (`kosync_documents`, one row per
  member and document), hand it back to that member's other devices, and — for a file the member has linked to a book
  — record a page on that member's own open read.
  - **First sight of a document** stores it unlinked: the hash, the device's model name, the last percentage and
    position, when. KOReader sends no title, so Account lists "Books on your KOReader" as "A book on Kobo_libra_2,
    41% through · first seen … · last synced …" with **Which book is this?** (the library's own search, books only)
    and **Not in this library** (dismissed: unlisted, still synced between the member's devices; "List them again"
    brings them back). At most **200 a member**: past it a new document takes the place of the unlinked one synced
    longest ago; a linked one is never evicted, and with all 200 linked a new one is answered 200 and not kept.
  - **Once linked**, `percentage × items.length`, rounded, inside 1…length, is the page, written through
    `addProgress()`'s own statements (`progressStatements()`, whose page is statement `ADDED_PROGRESS`, the one
    function every page goes through — the Kindle import's too, #125) and the item's refresh, in one batch with the
    bookkeeping that remembers which entry it made. An item with no `length` keeps the percentage and writes no page; Account says so.
  - **No open read and no reads of the book: one is started, dated today in UTC** — recording a page is what starting
    a book looks like (#34), as it is in the app. The device's day is unknown (no `tz` cookie, #69), so UTC's is used.
    A member who **finished or stopped** the book and has no read open gets nothing written, as in the app (#41):
    "Read again" first.
  - **Forwards only.** A page at or under the read's newest entry writes nothing (the position is still kept for the
    other device). Chosen over "lower after a reset": KOReader resets a book's position only when a file is reopened
    from scratch, and a reader jumping back to re-read a passage should not undo their progress. A new read ("Read
    again") starts from no entries, so a re-read syncs from its first page.
  - **One entry a book a day.** The entry this document's syncing made today (UTC), while it is still the read's
    newest, is moved on — its page, never its time, so the feed entry its insert made stays dated when that day's
    reading began — instead of a new one joining it. A page typed in the app in between is never edited: the device's
    next higher page is a new entry. `MAX_PROGRESS_PER_READ` still holds.
- **The throttle is login's twin, in a table of its own** (`kosync_attempts`, never `login_attempts`): a failed PUT is
  counted per sync username and per address (`addressKey()`: an IPv4 address, an IPv6 /64), in the statement that
  records it, before the answer: **5 per username, 20 per address, 30 across the instance, a 60-minute window**,
  answered 429 past any of them. A device whose username or address is at its limit is refused on every method, its
  right key included. Kosync failures never count towards login's household ceiling (#121) or a member's account.
  The statements read one index by its range and never say `INDEXED BY` (`KOSYNC_THROTTLE_SQL`, tested by plan).
  - **A GET never writes (#120): choice (b).** A failed GET is answered 401 and counted nowhere; counting happens on
    PUT. A GET reads a device's counters only for credentials that name a device, so a locked username's right key is
    refused 429 on a GET too, and a stranger's GET reads no row of the window. No crawl exception was needed. What
    (b) gives up: guesses sent as GETs are bounded by the key's 99 bits and Workers' 100,000 free requests a day, not
    by the five. Choice (a) — a named exception for a failed GET's row — was the alternative; (b) keeps #120 without
    one, and a cross-site page's `<img>` pointed at `/kosync` can't lock a household's sync either way.
  - **Past the instance's ceiling a right key still syncs**, as a right recovery code passes login's (#121): a
    stranger filling the table can't stop a household's reading. Wrong keys past it are answered 429 and not recorded.
- **The Origin check is skipped for `/kosync` and what is under it, by path** (`isKosyncPath()`, `src/index.ts`). A
  device is no browser and its key is what protects it; the check must not refuse it for a header. A browser gains
  nothing: a cross-site form can only POST, the one POST there is registration (refused), a PUT or a custom header
  needs a CORS preflight that the prefix answers 404 without CORS headers, and no handler there reads a cookie. A
  test posts cross-site with an admin's cookie to every kosync path and finds nothing written.
- **Every request body is read through `readLimited()`, 4 KB**, past which it is 413 unread. A body that isn't JSON,
  isn't an object or lacks a field is a 403 with the reference server's codes — after who is asking is checked, so a
  bad body from a stranger is a counted 401. No route there answers 500 for anything a device can send.
- **The share cache is cleared when a sync writes a page** (`clearSharePageCache()`), as a signed-in progress entry
  clears it: a page on a read is what share pages show with progress on, and Reading now. A sync that writes no page,
  or that signs nobody in, clears nothing, however often it is sent.
- **Private.** Devices and reported files are read only by their member's Account page and their device's own
  requests: no share page, feed, gift list, connection or export carries them. What a sync writes is the member's own
  reading, which reaches share pages and connections only through the existing switches and summaries. Not exported
  — like API tokens they are settings about a device, not item data; `npm run backup` carries both tables
  (`kosync_attempts` is transient, as `login_attempts` is). The privacy canary holds a device name, sync username,
  document hash and model name, and crawls `/kosync` with wrong keys and unknown names.

**The arithmetic.**
- *Rows written by strangers:* at most 30 failures a 60-minute window → 720 a day; each is a row and its one index
  entry going in and the same coming out (the prune, in the same batch) → **≤ 2,880 rows written a day**, of the
  100,000 free. A refused failure writes nothing.
- *Rows read by strangers* (measured, test/kosync.spec.ts): a failed PUT with the window full reads **43** rows (one
  read of the window to count, the device index, the prune); a failed GET **0**. At 43, D1's 5 million free reads are
  about 116,000 failed PUTs a day — more than Workers' 100,000 free requests. A first draft read the window in every
  statement of the batch, 193 rows a failure (26,000 a day would have spent the reads); the device is now looked up
  first and the window counted only for a device found.
- *A real device:* a PUT is one D1 call (7 statements), two when it writes a page; ~42 rows read with an empty window.
  Syncing on every page turn — KOReader's most eager setting — 300 turns a day is ~1,200 rows written (the document
  row and its indexes, the day's one entry), a reader a day.
- *The Account page* makes no D1 call more than it did: the panel's three reads ride `userWithTokens()`'s batch.

**The protocol, endpoint by endpoint — and how sure this is.** Written without network access to the reference
server or a device, from what is known of koreader-sync-server (Lua, Redis) and KOReader's `kosync` plugin. Every
answer is JSON (`application/json`), `cache-control: no-store`, with `default-src 'none'`.

| Endpoint | Nalanda answers | Confidence |
|---|---|---|
| `GET /kosync/healthcheck` | 200 `{"state":"OK"}` | High |
| `POST /kosync/users/create` | 402 `{"code":2005,"message":"Registration is off here…"}` | Medium: 402 is what the reference uses for its registration errors; the code 2005 and its wording are a guess (the reference's own is shorter). KOReader shows `message` |
| `GET /kosync/users/auth` | 200 `{"authorized":"OK"}`; 401 `{"code":2001,"message":"Unauthorized"}` | High |
| `PUT /kosync/syncs/progress` | 200 `{"document","timestamp"}` (unix seconds); 401 2001; 403 2003 "Invalid request" (missing percentage/progress/device); 403 2004 "Field 'document' not provided." | High for the 200 and 401; medium for which code each malformed body gets |
| `GET /kosync/syncs/progress/:document` | 200 `{}` when nothing; else `{"document","percentage","progress","device","device_id","timestamp"}`; 401 | High for the shape; `percentage` and `timestamp` are numbers, `progress` a string — the reference hands back what Redis held |
| ours: 429 `{"code":2429,…}` throttled; 413 `{"code":2003}` body too large; 404 `{"code":2404}` | — | KOReader treats any non-200 as a failure and shows the message |

**Unsure, to check against a real device:**
- Whether KOReader strips a trailing slash from the custom server address (`…/kosync/` would make `…/kosync//users/auth`,
  a 404 here). Account shows the address without one and says "exactly".
- Whether KOReader sends `progress` as a number for paged documents (PDF, CBZ). Accepted either way and handed back as
  a string; KOReader passes it through `tonumber()` for those.
- Whether any build sends the key in upper case, or a header Nalanda doesn't expect. The key is lower-cased; unknown
  headers are ignored.
- Whether KOReader reads `code` or only the HTTP status for 402 and 429 — the message is written to make sense shown.
- The reference's exact field validation (it refuses a key containing `:`); Nalanda refuses a colon, whitespace and
  control characters, and anything over 64 characters, in `document`.
- That "Register / Login" in KOReader sends `GET /users/auth` for Login (believed so; Register is the POST).

**Manual test plan** (a Kobo with KOReader installed, or the KOReader app on an Android phone; a Nalanda reachable
from it over https):
1. In Nalanda, Account → KOReader → Device name "Kobo" → **Add a KOReader device**. Note the server, username and
   password shown; reload the page and check the password is gone.
2. In KOReader, open any EPUB. Tap the top of the screen → **Tools** (wrench) → **Progress sync** → **Custom sync
   server** → type the server exactly → OK. Then **Register / Login** → type the username and password → **Login**.
   Expect KOReader to say you are logged in. (Pressing **Register** instead should show "Registration is off here…".)
3. Turn a few pages, then Progress sync → **Push progress from this device now**. Reload Account: under Books on your
   KOReader, "A book on <your device's model>, N% through". Account's device line says "last synced" today.
4. **Which book is this?** → search for the book's title in your library (it must be a book with a page count) →
   **This one**. Push progress again in KOReader. Open the book's page in Nalanda: your reading is In progress, started
   today, with a page ≈ N% of its page count.
5. Read on, push again: the same entry's page moves on (one entry today, not two). Go back a chapter and push: nothing
   changes in Nalanda.
6. On a second device (or the Android app) set up with a second KOReader device from Account, open the same file:
   KOReader offers to jump to the first device's position (Progress sync → **Pull progress from other devices now**).
7. Wrong password: log in with one character changed — KOReader reports Unauthorized. Push five times with it, then
   with the right one: "Too many failed sign-ins…" until the hour passes.
8. Account → **Revoke** the device: KOReader's next push or pull is Unauthorized.
9. **Not in this library** on a reported book removes it from the list; "List them again" brings it back.

**What it rules out:**
- **Registration from the device.** A device would make an account-shaped secret no member chose, outside Account.
- **The member's own password.** KOReader stores the MD5 of what is typed, a fast unsalted hash of a human's
  password, on a device that may be lost or shared; a generated one is worth nothing elsewhere.
- **Matching documents to books by themselves.** KOReader's hash is of the file's bytes (or its name), and says
  nothing of title or ISBN; a guess would write pages on the wrong book.
- **A new runtime dependency or server-side MD5.** The device sends the MD5; the server only takes SHA-256 of it.

**Touches:** §5 (`kosync_devices`, `kosync_documents`, `kosync_attempts`), §8 (a second token type, its throttle),
§9 (nothing new outside the app), #34, #41, #56, #69, #88, #120, #121.

**Tests:** `test/kosync.spec.ts` — the protocol end to end and a second device; registration refused; a wrong key, an
unknown name, a malformed key and none answered alike; a revoked device; the hash kept and the password shown once;
malformed bodies, too large, never 500; a cookie alone signs nothing in; a cross-site form post with an admin's cookie
writes nothing; the throttle by name, by address (/64), the ceiling, GETs counting nothing, login's table untouched;
rows read by a stranger; the plan of every statement; another member's document; the cap; dismiss and restore;
linking, the page, rounding, forwards only, once a day, a typed page between, a finished read, no page count, unlink,
books only; the share cache; a removed member and a reused id; a temporary password; names cleaned and the ten-device
limit; another member's revoke. `test/get-never-writes.spec.ts` crawls `/kosync` as a device, with a wrong key and
signed out; `test/privacy-canary.spec.ts` holds the sentinels.
