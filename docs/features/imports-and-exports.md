# Imports and exports

Every user-visible field leaves through `/export.csv` and comes back through the import — a rule of
the project, not a feature of a release ([CLAUDE.md](../../CLAUDE.md)). Four other formats come in.

## The Import / export page

Drop a CSV and the format is auto-detected: libib, Goodreads, StoryGraph, LibraryThing, Calibre, or a Nalanda
export. The file is parsed in your browser and posted 200 rows a batch (the server takes up to 250
a request) — the Worker's 10 ms of CPU can't parse a file
([#38](../decisions/038-csv-export-fetched-page-time.md)) — and **Preview
(dry run)** says how the rows map before anything is written: how many match, how many are new,
whose the reads become. The options are the shelf new items go on, a default type for a file
without one, whether libib's "music" means vinyl, and **Also set the date added of books already
here from the file**. A format's own catalogue columns (libib's `ensemble`, Goodreads'
`Binding`) are kept in the item's details, which share pages show. **A column nobody recognises
becomes a private custom field of that name**
([#119](../decisions/119-unrecognised-csv-columns-are-private.md)): a text field, shown on the
item's page and in the export's `custom` column, never on a share page unless an admin switches
that field on under Members. The preview names the fields it would make and every column it would
leave out, with why — the household already has its ten fields; you are a member (only an admin's
import adds a field: it fills the ones already here); the header is longer than a field's name; a
value is longer than 500 characters. A reading-site row that matches a book already here brings
none of them. **A row with a value longer than its field takes is left out whole**
([#123](../decisions/123-field-length-limits.md)) — a title over 500 characters, a description,
notes or a review over 10,000, a tag over 100 — and counted by what was too long, in the preview
and the result; an import never cuts a value to fit. An export of an item stored before the limits
existed, with such a value, is left out the same way when it is imported: shorten it on the item's
edit form first. `Location` and `Notes` land in those fields in every format, and anything else
private a file might carry (reads and their dates, reviews, loans, plays, grades, prices, who added
it) goes to its own place or is dropped — never details, never a field. A spreadsheet's `Author`
and `ISBN` columns are read as the creators and the ISBN.

## From a reading site

Goodreads, StoryGraph and LibraryThing exports are **matched and merged**
([#14](../decisions/014-goodreads-csv-import-match-merge.md),
[#87](../decisions/087-storygraph-librarything.md)): a row is matched to a book already here by
ISBN-13, then ISBN-10, then title and first author (initials aside, a subtitle dropped), and the
file wins for the importer's rating and review, its notes are added after the household's, and its
shelves, read dates and read counts become reads — added, never removed. Everything else becomes a
Not owned reading-log entry, or an owned copy where the file says so (StoryGraph's Owned?,
LibraryThing's collections and Copies). Everything a file brings is the importing member's own:
each member imports their own export, and nobody's touches anyone else's reads. Re-running merges
instead of duplicating.

- **Goodreads** — shelves become tags (`read`, `currently-reading` and `to-read` become status);
  Read Count that many finished reads; a title's "(The Dark Tower, #1)" a new book's series.
  [runbooks/import-from-goodreads.md](../../runbooks/import-from-goodreads.md).
- **StoryGraph** — every dated range in Dates Read is a read of its own; star ratings in halves and
  quarters; Format the copy's form; moods, pace and content warnings your private notes.
  [runbooks/import-from-storygraph.md](../../runbooks/import-from-storygraph.md).
- **LibraryThing** — "Last, First" authors turned round; Date Started and Date Read; Media, Comment
  and Private Comment, Collections, Series and Volume, Languages; Other Call Number the location;
  money and condition dropped. [runbooks/import-from-librarything.md](../../runbooks/import-from-librarything.md).

## From Calibre

A Calibre catalogue — the CSV from *Convert books → Create a catalog*, or `calibredb list
--for-machine`'s JSON — brings the household's e-books ([#124](../decisions/124-calibre-import.md)).
Each row is a book **held as an e-book** (an audiobook when every file is audio). A row that matches
a book already here — by ISBN, then title and first author — **only adds** to it: the e-book format
beside the paperback, an ISBN it lacked (or the file's as an "also held as" edition), its series, the
file's tags, the importer's rating where they had given none. Nothing typed is changed, and a second
import changes nothing. The rest are added, **owned** unless the page's choice says "Catalogue them as
not owned"; a matched book keeps whatever it says now. No file path, Calibre id or library name is
stored; a Kindle ASIN and Calibre's `#custom` columns become private custom fields; Calibre keeps no
reading, so none is made. A row over a field's limit is left out whole, as any importer's is (its
`comments` too: the member's text, measured with its HTML gone, never shortened). The column names were
taken from Calibre's documentation, not a real export.
[runbooks/import-from-calibre.md](../../runbooks/import-from-calibre.md).

**Date added, from the file** ([#90](../decisions/090-import-date-added.md)): a new book is dated by
the file's Date Added or Entry Date (libib's `added` likewise), so newest-first and "Unread for
years" mean what they say. A book already here keeps its date unless the box is ticked; then
re-importing the same export re-dates the matched ones, and the preview says how many.

## From libib

libib exports one CSV per collection; each imports as it is, insert-only, so re-running one
duplicates ([runbooks/import-from-libib.md](../../runbooks/import-from-libib.md)). A `group` becomes a
tag and the series; `price` the purchase price, when the household currency is set; a `location`
column the location. Imported items start coverless: run the backfill afterwards
([cataloguing.md](cataloguing.md#covers)).

## Kindle highlights

A separate form on the same page takes `My Clippings.txt` or a notebook export and makes each
highlight a quote ([reading.md](reading.md#quotes-and-highlights),
[runbooks/import-from-kindle.md](../../runbooks/import-from-kindle.md)). Its preview also suggests, for a book
already here, a read started on the first clipping's day and the furthest page a clipping names — ticked boxes,
written only when ticked, in the importer's own reads, forwards only, never a finish, never on a feed
([#125](../decisions/125-progress-from-kindle-clippings.md)).

## The Nalanda export

**Export everything as CSV** fetches `/export.csv` 250 items a request and joins the pages in the
browser ([#38](../decisions/038-csv-export-fetched-page-time.md)); the plain link streams the whole
catalog in one request, which a large catalog can push past the free plan's CPU limit. One row per
item: shelf, type, title, creators, ISBNs, publisher, published, series with its number and total,
description, length, status and dates, the household rating and review, `reviews` (everyone's, with
who wrote each and when), notes, location, tags, copies, `loans` and `borrowed` (every one, open
and returned, with borrower or lender, dates, contact and note), price and currency, a record's
grades, `reads` (each with its reader), `plays` (each with who logged it), progress and its
history, `wanted_by`, `purchase_links`, formats, editions, language, original title, `quotes`,
`added_by`, and `details`.

**What round-trips.** A Nalanda import adds every row as a new item — it never merges, so importing
a file twice adds everything twice — and brings back each item's tags, series, reads, reviews,
loans, borrows, plays, wants, links, editions and quotes in one batch. Names are matched as a read's
reader is: in an admin's import a name that is a member here keeps what's theirs and a former
member's stays nobody's; anything else, and everything in a member's import, is the importer's. A
date that isn't one is dropped rather than guessed at, and so is money without a currency or a
grade off the scale. Older exports import without the columns they lack.

**Not in the CSV**, by decision: reading goals, saved views and display names — about people and the
household, not items; backups carry them — covers, which the backfill refetches, API tokens, and
connections' data, which an admin exports as JSON from **Borrowed → Export connections data**.

**No formulas** ([#91](../decisions/091-csv-formula-guard.md)): a cell beginning with `=`, `+`, `-`,
`@`, a tab or a carriage return leaves with a `'` in front, which spreadsheets show as text, and the
import takes exactly that one quote off again.

## Backups

`npm run backup` exports every table, data only, to `backups/remote-<date>/`
([#10](../decisions/010-backups-per-table-data-exports.md)) — D1 can't dump a database holding an
FTS5 index, so the schema comes from `migrations/` and the search index rebuilds on restore.
[runbooks/backup-and-restore.md](../../runbooks/backup-and-restore.md) covers routine backups, D1's
Time Travel, restoring, and keeping a restored copy away from your connections.
