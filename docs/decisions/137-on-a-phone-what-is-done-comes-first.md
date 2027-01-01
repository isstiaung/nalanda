# §16 #137 — On a phone: what is done with an item comes first, a control says what it does, a count opens what it counts, and the page holds still

**Decided:** 2027-01-01 (the owner, using the library on a phone with a second member of the household: "the CTAs are not in an accessible place", "Record, Finish, Stop reading are super unobvious", "none of these are clickable", "I don't want any dead clicks"). Cited as `ARCH.md §16 #137`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

The app was laid out at a desk and checked on a phone for fit (#103). This pass was the other way round: what
a thumb meets first, whether each control says what it will do, and whether the page moves while it is read.

## The item page: actions first

An item's page ran head, ledger rows, description, details, reviews, quotes and only then its reading (or its
plays) and lending. On a phone Start reading, the page field and Lend were some 2,000px down, under the whole
description. Now `.item-actions` opens the body at every width: the book's Reading section or the game's or
record's plays, then lending; the ledger's rows and the description follow. Nothing is duplicated into a
floating bar: one form, in the first screen. A record's or game's *reads by person* (history, not an action)
stay below.

## A read in progress asks in words

Record and Finish were two primary buttons side by side, neither saying what it did, over a date box with no
name; a member meaning to note a page finished the book. The block now asks two questions, each in sight:

- **"Where are you up to?"**: the page field, its unit and **Save page**, the block's one primary button,
  with the hint under them.
- **"Finished, or stopping?"**, ruled off below: the date named beside it ("Finished on"), **Mark as
  finished** and **Stop without finishing**, both secondary.

The rule this replaces ("each form's own action is primary") still holds everywhere a form stands alone;
inside one block that holds several forms, one of them is the block's action.

The words used every day follow the sidebar's: Circulation is **Lending**, its fields **Borrower's name** and
**Due back**; **Log a play**; **Pick another**; **Recently added**. Accession, Holding and the ledger's other
nouns stay: they label, they are not pressed.

## A count opens what it counts, and Now names everyone

The Overview's five tiles are links (`<Stat href>`): Owned and Not owned to the shelf filtered to them (with
more than one shelf, to the shelves' table, where each has its count), Shelves to that table, On loan and
Overdue to Loans. Now reading & playing keeps one person's books together and, with more than one member,
names who has no book open — a member missing from the cards is one with nothing open, not one the page left
out. (A read is its reader's: it appears under whoever pressed Start reading. An admin who started one for
someone else moves it to them from the read's Edit.)

## Rules the stylesheet now keeps (`test/touch-and-motion.spec.ts`)

- **`:hover` only under `@media (hover: hover) and (pointer: fine)`.** A touch screen leaves `:hover` on
  whatever was last tapped: a row stayed highlighted, a spine stayed lifted. Pressed feedback is `:active`
  and the tap highlight, which need no gate.
- **`dvh` after `vh`** for the app's frame and the sidebar: a phone's `100vh` is the screen with the
  browser's bars folded away, so the drawer's last link sat under the toolbar.
- **Controls act on the tap** (`touch-action: manipulation`; pinch-zoom untouched) and a held finger does
  not select a button's label. The tap highlight stays the accent's tint (a settled choice), pull-to-refresh
  stays (these are documents), and zoom is never disabled.
- **A field is never wider than what holds it** (`max-width: 100%`): a dropdown takes its width from its
  longest option, and a 64-character username made a page scroll sideways.
- **What only a script works is `needs-js`, never `hidden` until app.js.** `boot.js` sets `<html class="js">`
  before the first paint, so those controls are laid out from the start; revealed later they pushed a shelf's
  covers down by up to 52px as the page loaded.
- **Eczar has stand-ins with its own measure** (`Eczar Fallback Iowan`, `Eczar Fallback Georgia`:
  `size-adjust`, `ascent-override`, `descent-override`), in `--serif` and in `SERIF_STACK`. A title set first
  in a system serif nudged when Eczar arrived, and a long one re-wrapped and moved the buttons under it.

Measured with one harness before and after (slow 4G, cache off, 390px with a 4× slower CPU and 1440px, 27
pages): 54 of 54 loads shifted; 8 do, seven by a rounding error, the eighth a worst-case title of several
lines that still re-wraps once at the desktop width.

## Motion: little, and where it says something

Two tokens, `--ease-out` and `--ease-drawer`. The phone's drawer opens on a sheet's curve (280ms) and leaves
quicker (200ms), its dimming fading in with it. Saving a page fills the progress bar in the swapped section
(`.htmx-added`). Marking a book finished draws a brass rule under "Finished …" and lets it fade — the one
moment that is marked, in that answer only (`justFinished`), never on a later visit. The bulk bar rises into
place. Nothing a key opens animates (the palette), nothing seen on every page does, and
`prefers-reduced-motion` still removes all of it.

## Not done, and why

- **`viewport-fit=cover`.** The safe-area insets the stylesheet names are zero without it, which is harmless:
  the browser keeps the page clear of the notch itself. Turning it on means padding every edge by hand, and
  that is only provable on the hardware; it was not to hand.
- **A floating action bar.** It would hold a second copy of forms that are now in the first screen.
- **Owned and Not owned across shelves.** There is no list of every shelf's items by holding; with several
  shelves the tiles go to the shelves' table. A cross-shelf list would be a page of its own.
