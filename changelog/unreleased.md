## [Unreleased]

<!-- Each pull request adds its entries here (### Added, ### Changed, ### Fixed, and ### Upgrading
for what a host must do; link runbooks as ../runbooks/…); a release commit renames this file to vX.Y.Z.md and starts a fresh one (ARCH.md §16 #42). -->

### Changed

- **An item's page puts what you do with it first.** Its reading (a book) or its plays (a game, a record),
  then lending, now sit under the title and above the details and the description, at every width. On a
  phone they were under the whole description ([ARCH.md §16 #137](../docs/decisions/137-on-a-phone-what-is-done-comes-first.md)).
- **A read in progress says what each control does.** "Where are you up to?" with **Save page** (was
  Record), and, set apart, "Finished, or stopping?" with the date named, **Mark as finished** (was Finish)
  and **Stop without finishing** (was Stop reading).
- **Plainer words:** Circulation is **Lending**, with **Borrower's name** and **Due back**; a game's or
  record's Played button is **Log a play**; **Pick another**; **Recently added**.
- **Now reading & playing** keeps each person's books together and names the members with no book open.
- **The Overview's counts are links** to what they count. With more than one shelf, Owned and Not owned open
  **Every shelf**, a new list across all of them.
- **Fewer dead ends.** A row on a shelf or in Search opens its item wherever it is tapped; a status opens the
  shelf filtered to it and Lent opens Loans; a shelf's Title, Completed and Rating headers sort; an item's
  page links its shelf (above the title), type, location, cover and the web addresses in its private notes;
  Edit has Cancel; Year in review's authors and the Overview's Reading now heading are links.
- A little motion: the progress bar fills when a page is saved, a rule is drawn under "Finished …" when a
  book is marked finished, and the phone's drawer opens and closes on a gentler curve. Reduced motion still
  removes all of it.

### Fixed

- **Recommended** no longer answers "Not found" from its own menu link on a library whose connections are not
  set up yet; it says what is missing.
- Pages no longer shift as they load: the title font has stand-ins with its own proportions, and a shelf's
  Select tools are laid out from the start.
- On a touch screen a tapped row, button or spine no longer keeps its hover look, the drawer's last link is
  no longer under the browser's toolbar, and a long username no longer makes a page scroll sideways.

### Upgrading

- No migrations and no new settings. If you have written down button names for your household, four have
  changed: Record is Save page, Finish is Mark as finished, Stop reading is Stop without finishing, and
  Played is Log a play.
