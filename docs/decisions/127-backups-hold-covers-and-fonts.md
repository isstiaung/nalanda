# §16 #127 — A backup holds the bucket's files too: covers and display fonts, once each, in one folder

**Decided:** 2026-12-22. Cited as `ARCH.md §16 #127`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Backups were the database alone, on the grounds that covers can be fetched again. That stopped being true with #73
(a cover photographed on the phone) and #96 (an uploaded font): neither exists anywhere but the bucket. The runbook's
advice for a lost bucket, clearing every `cover_key`, would also have thrown away the names those files go by.

**What was decided:**
- **`npm run backup` fetches the files after the tables**, `backup:local` too; `--tables-only` skips them. The
  database says which: `KEYS_SQL` in `scripts/object-keys.mjs` reads `items`, `trash` (a cover is kept until the
  purge, #74) and `display_fonts`. The cover keys on borrowed items, borrow requests and recommendations name files in
  a connected household's bucket, and are left alone. A test lists the tables with a `cover_key`, so a new one has to
  be placed on one side or the other.
- **One folder, `backups/objects/`, not one a backup.** A key is a random UUID whose bytes never change, so a file
  already there is backed up. Only new ones are fetched, each written under `.part` and renamed once whole. Nothing is
  deleted from the folder: an older backup may still name it.
- **The tables come first and stand alone.** A failed file is reported and the exit code is 1, but the SQL is whole
  and a second run fetches only the rest. A file the bucket itself lacks is listed and is no failure.
- **`npm run restore:objects`** writes back the files the database names, asking first for production. The content
  type is read from the bytes, by the app's own rules (the test holds the two together): a file that is neither a
  raster image nor a font is refused, so nothing scriptable reaches `/covers/`.

**What it rules out:** listing the bucket (wrangler can't, and an orphan isn't worth keeping); a copy of every file
in each dated folder; marking which covers are photos (#73: a photo is a cover like any other).
