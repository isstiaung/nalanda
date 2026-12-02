# Runbook: Import Kindle highlights

Your highlights and notes become quotes of yours on the books they are from (ARCH.md §16 #77),
private until you mark each one to show on share pages.

## Get the file

- **A Kindle device:** plug it in and copy `documents/My Clippings.txt`. It holds every
  highlight, note and bookmark the device has made, oldest first.
- **The Kindle app:** open a book's notebook and choose *Export notebook* → email; save the
  attached HTML. One book per file.

## Import

1. **Import / export → Kindle highlights**, pick the file and the shelf new books should go on.
2. **Preview (dry run)** says how many books are already here (matched by title and author)
   and lists the ones that would be added as “Not owned” reading-log entries. For each book
   **already here** it also suggests your reading, as ticked boxes under **Your reading, from these
   highlights**:
   - **Start a read on <day>** — the day of your first clipping of it, only if you have no read of
     it at all;
   - **You reached at least page N on <day>** — the furthest page a clipping names, dated by the
     clipping, only if you have no read of it or your open read is behind that page — and the clipping
     is no older than the last page you recorded (else it would sit behind it in your log).

   Untick what you don't want. Only clippings that carry a **page** count: a Kindle *Location* is
   not a page and is never converted into one, and the app's notebook export has no dates, so it
   suggests nothing. A finished book is left alone, nothing is ever marked finished, and only your
   own reads change — never another member's (ARCH.md §16 #125).
3. **Import highlights.** Each highlight becomes a quote dated when Kindle recorded it; a note
   Kindle attached at the same place becomes the quote's note. Bookmarks are ignored. What you
   left ticked is recorded with them; skipping the preview records no reading.

A book whose title or author is longer than 500 characters is left out, with its highlights, and counted — in
the preview and in the result (ARCH.md §16 #123).

Importing the same file again adds nothing twice. Everything is yours, the signed-in member's.
Find them under **Reading → Quotes**, or on each book's page, where you can edit a quote, add a
note, or tick *Show on share pages*.

## What it never does

- Nothing is sent anywhere: the file is read in your browser.
- No quote leaves the app unless you share it, and a note never does.
- A page it records never appears on your connections' feeds, today or dated in the past.
