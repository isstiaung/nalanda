# Changelog

Every release of Nalanda, newest first. Versions follow [Semantic Versioning](https://semver.org/):

- a **patch** release (1.1.x) fixes bugs;
- a **minor** release (1.x.0) adds features, and may carry database migrations that apply on their own when you deploy;
- a **major** release (x.0.0) needs something from you beyond deploying, or breaks compatibility with connected households on older versions.

Each release has an **Upgrading** section. Read it for every version between yours and the one you're moving to. [runbooks/updating.md](runbooks/updating.md) walks through an update. Your running version is on the **Account** page.

Each release's notes are a file of their own in [changelog/](changelog/), linked below. Changes merged since the last release are in [changelog/unreleased.md](changelog/unreleased.md).

## Releases

- [**1.15.0**](changelog/v1.15.0.md) — 2026-12-28 — Books credit where their details come from, Apple's artwork is no longer used, a library tells search engines to stay out on every page, deploys from your own machine check themselves first, and there is a runbook for putting a library behind Cloudflare Access.
- [**1.14.0**](changelog/v1.14.0.md) — 2026-12-22 — Reminders on your phone when something lent or borrowed is due, passkeys beside the password, one button that asks connected households for a title, and the whole interface in Hindi and Tamil. The Overview opens on the book you're reading, covers come first on a shelf, and backups now hold your cover photos and fonts.
- [**1.13.0**](changelog/v1.13.0.md) — 2026-12-02 — Who played and who won, a record picker for tonight, a palette that jumps to anything, a shelf seen as spines, catalogue cards and bookplates to print, and a stocktake that walks a shelf with the camera. Reading progress from KOReader, from Kindle highlights and as a percentage, and Calibre libraries imported as e-books. Share links can have Ratings and reviews, Reading now and Year in review pages, each off until an admin turns it on. And a security pass: a Content-Security-Policy on every page, a length limit on every field, share pages and a login throttle that can't be made to spend the day's database reads, a device approval that shows the device, and pages that never write when they're opened.
- [**1.12.0**](changelog/v1.12.0.md) — 2026-11-26 — Every tap shows it was heard: a button that sent a request carries a moving sheen until the answer arrives and won't send it twice. A camera scanner that opens one camera and closes it, loads its decoder once and says why it couldn't start. Borrow requests, recommendations and connections are declared as state machines. And Hono 4.13.16, with five security fixes.
- [**1.11.0**](changelog/v1.11.0.md) — 2026-10-16 — Nalanda made for a phone — thumb-sized controls, a shelf that lists its items and keeps every filter behind one Filters button, an item page that opens on its cover and title — and Now reading & playing, pinned in the sidebar, where tonight's page or last night's game is one tap away.
- [**1.10.0**](changelog/v1.10.0.md) — 2026-10-04 — Members sign in without anyone handing around a password — one-time invite and reset links, every device listed and signed out one by one, a new device signed in from one you hold — a way back in for a locked-out admin, and running your own Nalanda from a fork, all in the browser, updated with one click.
- [**1.9.0**](changelog/v1.9.0.md) — 2026-10-02 — Custom fields, the interface in Hindi and Tamil or your own translation, a display font per language, scanning a whole shelf in one go, a read-only demo on GitHub Pages, and the features documented page by page.
- [**1.8.0**](changelog/v1.8.0.md) — 2026-10-02 — Borrowing from friends, item history for admins, a read-only API with tokens of your own, imports from StoryGraph and LibraryThing that date each book by when it joined your collection, author A–Z, QR codes and feeds for share links — and every fix from a two-pass bug hunt across the app.
- [**1.7.0**](changelog/v1.7.0.md) — 2026-10-01 — Formats and editions, each item's language and original title, quotes and Kindle highlights, a 30-day trash, covers from your camera, creator and publisher pages, search operators, saved shelf views, new books from your authors and a series' missing volumes, link previews for share links, signing out other devices, today in your own time zone — and pages that read about a quarter of what they did.
- [**1.6.2**](changelog/v1.6.2.md) — 2026-09-30 — The Add page's search: it finds the game you typed, shows more results on request, and starts each result on the right shelf.
- [**1.6.1**](changelog/v1.6.1.md) — 2026-09-30 — Polish and fixes from using 1.6.0: Refresh from Discogs and BGG update in place, a book being re-read counts as In progress, a failed button says so, an expired session goes to the login page, and a sweep of small layout, wording and consistency fixes across the app.
- [**1.6.0**](changelog/v1.6.0.md) — 2026-09-30 — Year in review, game night, recommendations between connected households, what you paid for things, a sidebar in sections, an accessibility audit in CI, and Discogs' credit beside a record's pressing.
- [**1.5.0**](changelog/v1.5.0.md) — 2026-09-30 — A lot for games, records and reading: a play and listening log, reading goals (shared with connected households if you like), want lists with shop links and gift-list shares, series with what's missing and what's next, a record's condition and pressing from Discogs, where each thing lives, and loans in the export.
- [**1.4.0**](changelog/v1.4.0.md) — 2026-09-30 — What to read next, a book's lending history, bulk edit, and Nalanda on your phone's home screen with scanning that works offline, plus a security fix: a removed member's session could sign in as the next member created.
- [**1.3.0**](changelog/v1.3.0.md) — 2026-09-29 — Everyone's own reading: each member of a household now has their own reads, recorded pages, rating and review.
- [**1.2.1**](changelog/v1.2.1.md) — 2026-09-28 — Small fixes found while releasing 1.2.0.
- [**1.2.0**](changelog/v1.2.0.md) — 2026-09-28 — Re-reading: every read of a book is kept, so reading it again no longer overwrites the first read.
- [**1.1.0**](changelog/v1.1.0.md) — 2026-09-28 — A polish pass over every page, in light and dark mode, on desktop and phone, and the first release with version numbers and notes.
- [**1.0.0**](changelog/v1.0.0.md) — 2026-09-28 — The first versioned release: Nalanda as it stood when versioning began.
