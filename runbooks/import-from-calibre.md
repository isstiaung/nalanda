# Runbook: Import from Calibre

Brings the e-books you keep in [Calibre](https://calibre-ebook.com) into Nalanda as books **held
as e-books** (or audiobooks). A book already in Nalanda — the paperback on the shelf — is matched
and only *gains* what it lacked; nothing you typed is changed. The rest are added (ARCH.md §16 #124).

> **Not yet checked against a real export.** This importer was written from Calibre's
> documentation. If a column you expect doesn't arrive, the preview will show it as a new private
> custom field or not at all — please compare with the table below and report what your file's
> header row says. The columns to check are listed in
> [docs/decisions/124-calibre-import.md](../docs/decisions/124-calibre-import.md).

## Make the file in Calibre

**From the menus:** select the books (Ctrl/Cmd+A for all) → the arrow beside **Convert books** →
**Create a catalog of the books in your calibre library** → *Catalog format*: **CSV** → on the
**CSV/XML options** tab leave every field ticked (at least `title`, `authors`, `author_sort`,
`identifiers`, `isbn`, `formats`, `tags`, `series`, `series_index`, `rating`, `languages`,
`pubdate`, `timestamp`, `publisher`, `comments`, `uuid`) → **OK**. Calibre adds the catalogue to
the library as a book of its own (titled "My Books" unless you change it); use **Save to disk**,
or open its folder, to get the CSV.

**From a terminal** (Calibre closed, or with `--with-library` pointing at a running content server):

```
calibredb catalog ~/calibre-books.csv
```

or, as JSON, which Nalanda also reads:

```
calibredb list --for-machine -f all > ~/calibre-books.json
```

## Import into Nalanda

1. Log in **as the person whose ratings these are** → **/import**. A rating in the file becomes
   that member's own (ARCH.md §16 #43). An **admin** should run the first import: only an admin's
   import can make the private fields the ASIN and your Calibre custom columns go into.
2. Pick the file (`.csv` or `.json`) and the shelf **new** books go on. Matched books stay on
   their shelf. "Default type", "music as vinyl" and the date box don't apply.
3. Choose under **A Calibre catalogue's books**:
   - **These are e-books I have (owned)** — the default: each new book is one copy you own.
   - **Catalogue them as not owned** — each new book is a "Not owned" entry (`copies = 0`), for a
     household that keeps "owned" for what is on a shelf.

   The choice applies to the books the file **adds**. A book already in Nalanda keeps whatever it
   says now — an import never changes whether you own it; the preview counts those, and you set
   it on the book's page.
4. **Preview (dry run)** — for the first 200 rows: how many are **new**, how many **match** books
   already here and what those would gain, rows **left out** and why (no title, or a value longer
   than its field takes — a title, authors or publisher over 500 characters, a description or notes
   over 10,000; such a row is left out whole, never cut, so shorten it in Calibre), how the ratings
   were read (out of ten, or stars out of five), and the private fields it would make. Nothing is
   written.
5. **Import** — 200 rows a batch.

**Re-running is safe**: every book imported last time matches on the next run, and a second import
of the same file changes nothing.

## What maps where

| Calibre | Nalanda |
|---|---|
| `title` | Title (a row without one is left out) |
| `authors` ("A & B"; "Last, First" turned round) — `author_sort` only when `authors` is empty | Creators |
| `isbn`, else the `isbn:` in `identifiers` | ISBN-13 or ISBN-10 |
| `identifiers`: `amazon:`, `amazon_uk:`…, `asin:`, `mobi-asin:` shaped like a Kindle ASIN (`B0…`) | A **private custom field named ASIN** — never a barcode, never on a share page |
| `identifiers`: anything else (`goodreads:`, `google:`, `url:`…) | dropped |
| `publisher` | Publisher |
| `pubdate` | Published (its day; Calibre's "undefined" date is none) |
| `timestamp` (when the book joined Calibre) | Date added, for a **new** book |
| `tags` | Tags |
| `series`, `series_index` | Series and number |
| `rating` | **Your** rating, 1–10. Out of ten when any rating in the file is above 5, otherwise read as stars out of five; the preview says which |
| `languages` (first one; `eng`, `fra`, … or a name) | Language; one Nalanda has no code for is left to the household's default |
| `comments` | Description, HTML removed (a very short one, under 40 characters, is dropped; one over 10,000 characters leaves its row out — it is your file's text, so it is never shortened) |
| `formats` | **Held as**: e-book; audiobook when every file is audio (mp3, m4b, m4a, aax…); both when it has both. Only the kind of file is read |
| `cover`, the paths in `formats` | **never stored** — they are paths on your disk |
| `id`, `uuid`, `size`, `library_name`, `title_sort`, `last_modified` | dropped |
| a custom column (`#genre`) or any column Nalanda doesn't recognise | on a book the file **adds**: a private custom field of that name (`genre`), never on a share page unless an admin switches the field on under **Members** (ARCH.md §16 #119). A household has at most ten fields; the preview names any that don't fit |
| `Location`, `Notes`, if you added them | the private location and notes |

Calibre keeps no reading history, so no reads are made: import your
[Goodreads](import-from-goodreads.md) or [Kindle](import-from-kindle.md) file for that — they
match the same books.

## What a matched book gains

A row matches a **book** already here by ISBN-13 → ISBN-10 → title and first author (as the
[Goodreads import](import-from-goodreads.md#matching-and-merge-rules) matches). It then gets, and
only where it is missing:

- **e-book** (or audiobook) added to how it is held;
- the file's ISBN, if the book had none — or, if it has a different one (the paperback's), the
  file's as an **"also held as"** edition, so scanning either barcode finds the book;
- its series, if it was in none;
- the file's tags, added to its own — up to the 50 a book holds (the preview says which books are full);
- your rating, if you had given none.

Never its title, authors, description, publisher, shelf, date added, copies, or a rating or series
already there. A book the file itself adds is matched the same way by its later rows — two Calibre
entries for one book (an EPUB and an MP3) make one book, counted once as new and once as matched.

## New books arrive without covers

Run **Cover backfill** on the Import page afterwards — it finds covers and descriptions by ISBN,
then by title and author. Calibre's own cover files are not uploaded.
