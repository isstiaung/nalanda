## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

> **To switch reminders on, add a key.** This release brings reminders of due dates, off until whoever runs the library
> stores one new secret, `PUSH_PRIVATE_KEY`. You make it yourself, free, in two commands: see **Upgrading** below.
> Everything else works without it.

### Added

- **Passkeys.** Sign in with a fingerprint, a face or a screen lock. Add one under **Account → Passkeys**; the log in
  page then offers it, and your password keeps working. A new password, or *Sign out other devices*, removes them all, so
  a lost phone can't sign in (ARCH.md §16 #131).
- **Reminders.** A device can tell you, at nine in the morning, that something lent or borrowed is nearly due, due or
  overdue. Turn it on under **Account → Reminders**, which appears once the library has its key (**Upgrading**, below). The notification's text never passes through
  Google's or Apple's service: they only carry an empty nudge (ARCH.md §16 #130).
- **Do your connections have it?** On anything you don't own, and on an Add result that isn't in your catalog, one
  button asks every connected household whether it is on a shelf they share, and whether a copy is free. Nothing is sent
  until you press it. A household has to be on this version too before it can answer (ARCH.md §16 #129).

- **The whole interface in Hindi and Tamil.** Lending, connections, sharing, the feed, search, series, goals, quotes, Year
  in review, bulk edit and every section of an item's page now follow the language you chose. Both are machine drafts:
  if you read either, download the strings from **Account**, correct them, and import the file or send a pull request
  (ARCH.md §16 #93).

### Fixed

- The page that confirms a bulk delete said it could not be undone. Deleted items wait in the trash for 30 days, and it
  now says so.
- A household's own translation file can be up to 512 KB: a full Tamil one had outgrown the old limit of 200 KB.
- **Backups now include covers and display fonts.** A cover photographed with a phone, or an uploaded font, was kept
  only in Cloudflare's storage: losing that lost it for good. `npm run backup` now also fetches every cover and font
  into `backups/objects/`, only new ones after the first run, and `npm run restore:objects` puts them back
  ([runbook](../runbooks/backup-and-restore.md), ARCH.md §16 #127).

### Changed

- **The Overview opens on the book you're reading**, with its progress and a field for the page you've reached, then your
  shelves. Read next, tonight's game and record pickers, and setting a goal moved below them (ARCH.md §16 #132).
- **Fewer pills on a shelf's table.** Completed, Not started and Owned are plain words now, so In progress, Lent and Not
  owned stand out. Owned still turns to Not owned with a press.
- **Covers come first on a shelf.** The checkbox no longer sits on every cover: it appears as you reach one, and on a
  phone a **Select** button brings them out. An item with no cover gets a title page with its name on it, in place of an
  emoji. Opening an item carries its cover across to its page (unless your device asks for less motion). *Save view*
  appears once you have filtered or sorted something, and a book you haven't started leads with **Start reading**
  (ARCH.md §16 #128).
- Dependencies updated within their ranges, clearing the critical advisories against Vite and cross-spawn. Both are
  development tools: nothing in the running app was affected.
- The test suite runs on Vitest 5 and `@cloudflare/vitest-plugin`, the new name of Cloudflare's test integration, which
  clears every high-severity advisory left in the development tools.
- Hono 5, the web framework's new major version. Nothing changes for a host.

### Upgrading

- **New, optional secret: `PUSH_PRIVATE_KEY`, for reminders.** It is the key your library signs its notifications with.
  From the project folder:

  ```sh
  npm run push:keygen                        # prints the key; saves it nowhere
  npx wrangler secret put PUSH_PRIVATE_KEY   # paste it here
  ```

  Then, on each device, **Account → Reminders → Remind me on this device**. Without the key there are no reminders and
  nothing else changes. Running a fork from the browser, or something not showing up?
  [The runbook](../runbooks/deploy.md#reminders) has the steps.
- This release adds two migrations (0070, 0071) and Nalanda's first cron trigger, hourly. Both arrive with the deploy, inside the
  free plan.
