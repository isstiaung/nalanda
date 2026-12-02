# §16 #123 — Every free-text field has a length limit, counted in characters: a form refuses a value over it, an import leaves the row out and says so, a provider's text is shortened — and every POST reads its body up to a ceiling

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #123`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

A security review found that most of what a member can type, or a file can carry, had no length at all. An item's
title, creators, publisher, location, notes and description, a tag from an import and a share link's name took
whatever they were given: a title of 20,000 characters was accepted, and one of a megabyte goes into every page that
lists the item, for everyone — megabytes of HTML and many times a request's CPU. A shelf's name was the same until it
was capped at 100; this is the rest. The same review found that the forms anyone can post without signing in — login
first among them — read a body of any size before doing anything else.

Two ways to hold a limit were put to the owner: cut what is too long, or refuse it. **The owner chose "Refuse over a
limit"**: a form refuses an over-long value with an error, and an import skips the row and counts it — nothing is
ever truncated. A cut loses what someone wrote without telling them, and a cut in the wrong place leaves half a
character behind (a 500 was traced to exactly that).

**What was decided:**

- **One module, `src/lib/limits.ts`,** holds the limits the forms (`maxlength`), the routes (the refusal), the import
  (the skipped row) and the writing functions (the last guard) all read. A new free-text field takes its limit from
  there. Limits that existed before stay in their own files with their own values — none was changed — and the table
  below is the one place that lists them all.
- **Lengths are counted in characters — Unicode code points — not UTF-16 units** (`charCount()`, `longerThan()`): an
  emoji is one character, and five hundred of them are a title. A browser's `maxlength` counts UTF-16 units, so it
  stops such a title early; it is a help for the honest, and the server's count is the rule. (`longerThan()` costs
  nothing for an ordinary value and nothing for a megabyte: at most `max` units is at most `max` characters, and more
  than twice `max` units is more.) A textarea's line break is one character: the item form and the review form store
  it as `\n`, where a browser posts `\r\n`, so the count a person sees is the count that is checked. A tag is
  counted as it is stored, trimmed and lowercased (`tagsProblem()`): lowercasing can lengthen one (`İ` becomes `i`
  and a combining dot), and a tag counted as typed could be stored longer than the form would take back.
- **A form refuses, whole, with the field named.** The message says which field, how long it is and the most it
  takes — *Title too long: 20,000 characters, and the most it takes is 500. Shorten it and save again.* — as a
  `role="alert"` the field points at (`aria-invalid`, `aria-describedby`), with every field holding what was typed.
  Status 400, as a full page and as an htmx answer (a scan's or a search result's add gets the sentence). Nothing is
  written: not the item, not its tags, not its series. The short forms that already answered a refusal with a
  sentence (a shelf's name, a loan) answer this one the same way.
- **An import leaves the row out, whole, and counts it by what was too long** — *3 rows left out: a title longer
  than 500 characters* — in the preview and in the result (`tooLong` in `/api/import`'s answer, `public/import.js`).
  Never a cut copy of the row, never half of it. The check is on the mapped row, so it is one rule for libib,
  Goodreads, StoryGraph, LibraryThing and Nalanda's own export: the item's fields, each tag, the series' name, each
  review, each loan's and borrow's text, the `details` cell, a date's text. It costs no D1 call: the batch is the
  same one batch, without that row. Two things an import brings are *not* a reason to leave a row out, each already
  decided and already counted:
  - an **unrecognised column's value** over 500 characters is left out by itself and counted as not fitting, and the
    row is kept (#119);
  - a **Goodreads, StoryGraph or LibraryThing note for a book already here** is added after the household's own
    notes (#87). When the two together would pass what notes hold, the file's note is left out and counted
    ("no room left for the file's notes") and the rest of the row — the rating, the review, the reading — still
    merges: the household's notes are never cut, and a row is not refused for a field it didn't make too long. The
    room is read in the call that already reads the book's reads, and checked again in the statement that writes.
- **A Kindle file's book** whose title or author is over 500 characters is left out and counted (it used to be cut).
- **Text nobody here typed is shortened, not refused** — and only that text. A metadata provider's description can
  be longer than 10,000 characters, and an add from a scan must not fail on it: every candidate a provider makes
  passes through `fitCandidate()` (`src/metadata/provider.ts`), and `cleanDescription()` fits what it cleans, so a
  lookup, a search, "Add all" and the cover backfill only ever hand on text that fits. `fitText()` ends it at the
  last sentence that fits — or, failing that, the last word — and adds an ellipsis, so what is kept reads as
  shortened, and it never splits a character. The same for **another household's** text made into an item here (a
  recommendation taken onto a want list: a peer may send a title of 1,000 characters).
  - **BoardGameGeek's description is the exception to the exception** (#44: BGG's terms forbid modifying its data, so
    a description is kept whole). One over the limit is **left out** rather than shortened; the game's page still
    links to BGG's own. None that long is known.
- **What was stored before is left as it is.** No migration, no rewrite: a limit is enforced in code, on the way in,
  and never as a CHECK constraint (which would be a migration that can fail on existing rows, #102). An item whose
  stored value is over a limit still renders, searches, exports, is tagged, moved, lent, re-covered, deleted, and
  restored from the trash exactly as it was (`importItems(…, { stored: true })` — the trash brings back what was
  stored, limits or not).
  - **Editing it: the form refuses until that field is shortened**, naming the field and its length. The edit form
    posts every field, so there is no telling "left alone" from "typed again", and letting an over-long value
    through whenever it equals what is stored would keep megabyte titles alive for ever; the refusal is the moment
    the household finds them, with the whole value in the field to cut down. Writes that don't touch the field are
    not held up by it: the guards look only at the columns a write sets.
  - **Re-importing it** (an export of such an item) leaves that row out, by the rule above. The Upgrading note says
    how to find them first.
  - **Tags count too.** An import's row with more than the 50 tags an item takes is left out and counted ("more
    than 50 tags"), as an over-long one is; a merge onto a book already here (Goodreads, StoryGraph, LibraryThing,
    Calibre — and a Calibre row folded into a book its batch adds) takes the file's new tags in the file's order
    only while the book holds fewer than 50 (`tagsWithRoom()`), and the preview and the result count the books it
    filled (`tagsFull`). The rest of the row still merges. An import never makes a book its own form refuses;
    the form's rule is unchanged. Bulk edit's "Add a tag" holds to it too: an item the new tags would take past 50
    gets none of them — never some of a list — and is counted "skipped", which the shelf's notice says.
    (`bulkAddTags()`; the 50 applies to the item, the 20 in one action is unchanged.)
- **The writing functions guard too**, behind every route's check, so a new caller can't forget:
  `createItem`, `createItemWithTags`, `updateItem`, `updateItemWithTags`, `addScannedItems`, `importItems`,
  `mergeImportItems`, `setItemTags`, `bulkAddTags`, `bulkMove`, `updateReview`, `updateSeries`, `createShare`,
  `saveView`, `createLoan`, `lendIfFree`, `borrowIfNotOwned` throw `FieldTooLongError`. A route that sees one has a
  bug — it should have refused first, with the field's own message — and the request ends in a 500, loudly.
- **Existing cuts, where they stay, no longer split a character.** A quote (5,000), its note and page, an edition's
  publisher and year, and a loan's due text and edition from a file were always kept to a length by cutting, with
  `slice`, in UTF-16 units; they are cut at the same lengths with `firstChars()`, between two characters. What is
  sent to another household was cut the same way and is now cut with `cutUnits()` — still in UTF-16 units, because
  that is what the peer's check counts. Three cuts became refusals, their limits unchanged: a saved view's name, a
  borrow's lender, contact and note, an API token's name.

**Every limit, in one table.** "New" is this decision's; everything else existed and is unchanged in value.

| Field | Limit | Over it | Where it lives |
|---|---|---|---|
| Item: title, original title, creators, publisher, location | 500 characters | refused; row left out | `ITEM_TEXT_LIMITS` — new (bulk edit's location was already 500) |
| Item: description, notes, review (a member's, each) | 10,000 characters | refused; row left out | `ITEM_TEXT_LIMITS`, `MAX_REVIEW` — new |
| Item: published, ISBN-13, ISBN-10 / UPC | 100 characters | refused; row left out | `ITEM_TEXT_LIMITS` — new |
| Item: the details JSON box, a file's `details` cell | 600,000 characters | refused; row left out | `MAX_DETAILS_JSON` — new (above the ~280,000 the most a provider fills comes to, so a record's details always round-trip and its edit form is never refused for them) |
| A file's reading date, as text | 100 characters | row left out | `importRowProblem()` — new |
| Tag | 100 characters; 50 on one item (its form, an import's row, a merge); 20 in one bulk action | refused; row left out; a merge takes what fits, counted; bulk "Add a tag" skips an item it would fill past 50 | `MAX_TAG`, `MAX_TAGS_PER_ITEM` (the form and bulk edit had 100; imports and a tag's share link are new; the 50 was the form's alone — an import's row of 51 or a merge onto a full book made an item its own form then refused) |
| Series name | 200 characters | refused on a form, row left out (new); cut for a provider's | `MAX_SERIES_NAME`, `src/lib/series.ts` |
| Share link's name | 500 characters | refused | `MAX_SHARE_NAME` — new |
| Shelf name | 100 | refused | `MAX_SHELF_NAME`, `src/routes/libraries.tsx` |
| Saved view's name | 60 characters (20 views a shelf; its filters 2,000) | refused (was cut) | `MAX_VIEW_NAME`, `src/db/queries/libraries.ts` |
| Loan: borrower, contact | 200 characters each | refused; row left out | `MAX_LOAN_NAME`, `MAX_LOAN_CONTACT` — new |
| Borrow: lender, contact; note | 200 each; 500 | refused (was cut); row left out | `MAX_LOAN_NAME`, `MAX_LOAN_CONTACT`, `MAX_LOAN_NOTE` |
| A loan's due text and edition, from a file | 200; 40 | cut, between characters | `src/lib/loans.ts` |
| Username, for a new account | 64 characters | refused | `MAX_USERNAME` — new (existing accounts are as they are) |
| Display name; a play's guest name | 40 characters | cut, between characters | `MAX_DISPLAY_NAME`, `MAX_GUEST_NAME` |
| API token's name | 60 characters | refused (was cut) | `MAX_TOKEN_NAME` |
| Custom field's name; its text value | 40; 500 | refused; in a file, the value left out and counted (#95, #119) | `MAX_CUSTOM_NAME`, `MAX_CUSTOM_TEXT` |
| An unrecognised CSV column's header | 40 | the column left out and named (#119) | `cleanCustomName()` |
| Quote; its note; its page | 5,000; 2,000; 40 characters (500 quotes an item) | cut, between characters | `src/lib/quotes.ts` |
| Kindle book's title, author | 500 characters | book left out (was cut) | `kindleBookTooLong()` |
| Purchase link's label; its address | 60; 2,000 (20 links an item) | label cut; address refused | `src/lib/links.ts` |
| "Also held as": publisher; year | 200; 20 (20 an item) | cut, between characters | `src/lib/formats.ts` |
| Bookplate text; a display font's file name | 60; 80 | cut, between characters | `MAX_PLATE_TEXT`, `MAX_FONT_NAME` |
| Household's name, to connections | 80 | refused | `MAX_HOUSEHOLD_NAME` |
| Connection view's name | 80 | refused | `MAX_VIEW_NAME` (`src/federation/config.ts`) |
| Comment to a connection | 2,000 | not sent | `MAX_COMMENT_CHARS` |
| Borrow request's note; a recommendation's note | 500 each | not sent | `MAX_BORROW_NOTE_CHARS`, `MAX_RECOMMEND_NOTE_CHARS` |
| Received from a connection: title, creators, publisher; a feed's review; an item page's description and review; a name; a date | 1,000; 8,000; 20,000; 64 (a household's, 80); 200 | the message is refused | `src/federation/config.ts`, `items.ts`, `messages.ts`, `parsePeerName()` |
| Sent to a connection: the same fields; a tag; a details value | the same; 50; 500 | cut, between characters | `cutUnits()` in `src/federation/items.ts` |
| A notification's household name and subject | 200 | cut | `src/db/federation.ts` |
| A device's name; the place it asks from | 60; 80 | cut | `src/lib/devices.ts`, `src/lib/place.ts` |
| A translation file; one string in it | 200 KB; 2,000 | refused | `src/i18n/index.ts` |
| The command palette's query; a creator's name in an address | 100; 200 | cut; not found | `PALETTE_MAX_QUERY`, `src/routes/creators.tsx` |
| Discogs' own text (label, format); a genre | 300; 60 | cut | `src/metadata/discogs.ts` |

The federation limits count UTF-16 units, as they always have, on both sides: what is sent is what the receiver
checks. A title within 500 characters is within a peer's 1,000 units, and a description within 10,000 within its
20,000, so nothing typed under the new limits is ever cut on its way to a connection.

**Bodies.** Every POST's body is read by the app before its handler runs, up to a ceiling for its kind
(`src/lib/body.ts`), counted **as the bytes arrive** — a chunked body declares no length, and a declared one can lie —
with `readLimited()`, which connections' routes already used. Past the ceiling the answer is **413**, and the rest
of the body is abandoned.

| Who posts | Ceiling | Why that much |
|---|---|---|
| A public form — `/auth/login`, `/auth/logout`, `/setup`, `/pair`, `/pair/scan`, `/pair/scan/status`, `/recover`, `/join/<secret>` | 16 KB | the largest is a username, a password and a secret: under a kilobyte. Refused before any D1 call and before PBKDF2 |
| A signed-in form (`application/x-www-form-urlencoded`, or anything not below) | 1 MB | the longest a page posts this way is a review: 10,000 characters, 120 KB at most percent-encoded (the item form is multipart) |
| A signed-in multipart form | 8 MB | a cover photo (4 MB at most, `UPLOAD_MAX_BYTES`) or a font (2 MB) and the fields beside it — and room for a photo a little over, so it gets the form's own "too large", not a bare 413 |
| A signed-in JSON post — an import's batch, a Kindle batch, "Add all", a stocktake report | 8 MB | `public/import.js` closes a batch at 200 rows, 1,000 loans (#57) or 1.5 million characters, so a batch is a few megabytes at most |
| Connections' own routes (`/federation/…`) | 16 KB, 64 KB | their own `readLimited` calls, unchanged (`src/federation/config.ts`) |

The signed-in ceiling sits after the session check, so someone signed out has no body read by a signed-in route at
all — they are sent to sign in. `test/body-limits.spec.ts` posts twenty kilobytes, chunked, signed out, to every
POST route the app registers (read off its route table) and fails on one that is neither refused nor sent to sign
in: a public POST added without its name in `PUBLIC_POSTS` is found.

**What it rules out:**
- **Truncating** what a member typed or a file carried, anywhere; a new `slice` on a string that is stored.
- **A limit as a CHECK constraint or a migration that rewrites long values** — existing data is the household's, and
  a constraint that fails on a row already there would break a fork's unattended sync (#102).
- **A limit per caller.** A number written into a route or a form is a limit the next write path won't have.
- **Counting UTF-16 units** for anything new, or bytes: a limit is in the characters a person sees.
- **Shortening a member's text "helpfully"**, as a provider's is: theirs is refused, for them to shorten.

**Not covered, knowingly:** a quote, an edition's publisher and a purchase link's label are still cut rather than
refused (now safely) — their forms answer with a redirect, and turning those into refusals that keep what was typed
is a change to each form; a saved view's `params` is cut at 2,000 units before it is parsed and
rewritten from known keys. Comments and notes to a connection over their limit are not sent, and the page they
return to doesn't say why — the field's `maxlength` is what stops it first.

**Touches:** §5 (`items`, `tags`, `series`, `shares`, `loans`, `borrows`, `saved_views`, `reviews`), §8 (the public
forms), §9, #14, #44 (amended: an over-long BGG description is left out), #57, #87, #95, #119, SECURITY.md,
docs/conventions.md, docs/adding-a-column.md.

**Tests:** `test/field-limits.spec.ts` — counting (an emoji is one; a megabyte is decided by its length);
`fitText()` at a sentence, at a word, never through a character; every candidate and every cleaned description
fitting; "Add all", a scan result's own form and the cover backfill with a provider's 22,500-character description;
each item field at its limit and one over, made and edited, nothing written; five hundred and ten thousand emoji; a
line break as one character; the form's alert tied to its field, everything typed kept, `maxlength` on each; the
htmx answer; tags, the series' name and the details box (and the most Discogs fills, saved back from the edit form); a review's own form, open with what was typed; an item
stored over the limits rendering, exporting, tagged, moved, lent, deleted, restored — and its edit form refusing
until each field is shortened; every writing function's guard; bulk edit, series, share links, saved views, loans
and borrows, token names, usernames; imports — libib, Nalanda's own (within limits, back as it was; over one, left
out by name), Goodreads (new and matched, and notes with no room), StoryGraph, LibraryThing, an unrecognised
column, Kindle — and the same D1 calls with a row left out. `test/body-limits.spec.ts` — a megabyte to login,
declared and chunked and lying about its length: 413, no statement run, no `login_attempts` row, `deriveBits` never
called; an ordinary login still signing in; every public form; the crawl of every POST route signed out; a
megabyte of form and eight of JSON signed in; `readLimited()`. `test/import-batches.spec.ts` — the page's own words
for rows left out, and a batch closing at a size. `test/recommend.spec.ts` — a peer's 900-character title made
into a want.
