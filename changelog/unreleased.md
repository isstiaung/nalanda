## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Fixed

- **Backups now include covers and display fonts.** A cover photographed with a phone, or an uploaded font, was kept
  only in Cloudflare's storage: losing that lost it for good. `npm run backup` now also fetches every cover and font
  into `backups/objects/`, only new ones after the first run, and `npm run restore:objects` puts them back
  ([runbook](../runbooks/backup-and-restore.md), ARCH.md §16 #127).

### Changed

- Dependencies updated within their ranges, clearing the critical advisories against Vite and cross-spawn. Both are
  development tools: nothing in the running app was affected.
