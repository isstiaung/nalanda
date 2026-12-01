## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Changed

- Inside the code only: `src/db/queries.ts` (6,014 lines) is now eighteen modules in `src/db/queries/`, one per
  domain, and re-exports exactly what it did. Nothing a household sees changes (ARCH.md §16 #106).

### Fixed

- A test of bulk moves used a fixed date that aged out of a connection view's 90-day window on 2026-11-30 and has
  failed since; it now counts back from today. CI now also runs every Monday on `main`, and by hand, so a test that
  fails with the calendar is seen that week.

### Added

- **Stocktake.** A shelf page has a Stocktake button: walk along the shelf — or one location on it — scanning every
  barcode with the camera, a handheld scanner or by typing, and each scan is listed and said aloud ("Scanned 12: The
  Dispossessed"). The report then shows what is **Here**, what is **Missing** (owned, has a barcode, not scanned —
  with who has it on loan), what is **Elsewhere** (with a one-tap "Move here"), what is **Not catalogued** (hand
  those to Add items) and what **Can't be scanned** (no barcode: tick off by eye). The scans stay on the device, as
  held scans do, until you start over; the server stores nothing, and nothing leaves the app (ARCH.md §16 #112).
- A canary test of the privacy rules (`test/privacy-canary.spec.ts`): a sentinel in every private field, then every
  share page, feed, gift list and connection endpoint searched for it, with every switch on.
