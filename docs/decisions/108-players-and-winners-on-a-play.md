# §16 #108 — A board game's play may say who played and who won: `play_players`, members and hand-typed guests, private, optional at logging and editable after

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #108`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

#54 made a play a date and nothing else — "no players, winners, scores or durations". The owner asked for the first
two. A play stays the household's and stays one row; who sat down to it hangs off it.

**The table (migration 0063, generated, additive: one CREATE TABLE, two indexes).** `play_players(id, play_id, user_id,
name, won)`: one row a seat. `play_id` cascades with the play (and so with the item). A seat is a **member**
(`user_id`, `name` NULL) or a **guest** (`user_id` NULL, `name` as typed — cleaned and capped exactly as a display name
is, `cleanVisibleText()`, 40 characters). `won` is per seat, so **several winners** are a tie or a co-op win, and none
is a play nobody won or nobody recorded. At most **20 players a play** (`MAX_PLAYERS_PER_PLAY`); a member sits once, a
guest once by name whatever its case (`normalizePlayers()`, which keeps the order given).

**A member removed leaves an unnamed seat — no name is snapshotted.** `user_id` is `ON DELETE SET NULL`, and
`deleteUser()` clears it in its batch too, as it does `plays.logged_by`, `reads.reader_id` and `reviews.user_id`. The
seat stays, with its win: the game's count of players and of wins doesn't change because the household did, and it
reads "Former member". The alternative — copying their name into `name` as they go — was turned down: every other
trace of a removed member in this database becomes nobody's (#43, #54), names are resolved when serving and never when
recording (#45), and a row that kept a person's name after an admin removed the person would be the one place the app
remembers them against that. Anyone who wants the name back can type it as a guest on that play. (User ids are reused,
#56: the seat is cleared in the removal's own batch, so a newcomer given the id never inherits it.)

**Board games only, in the UI and in SQL.** A record's play has no players (`hasPlayers()`); the INSERT checks the
play is the item's and the item a board game, so a hand-made request for a record writes nothing.

**Optional at logging; Played stays one tap.** The log form gains a closed `<details>`, "Who played?": every member a
row with *played* and *won*, and four rows for guests. Untouched, nothing is sent and nothing kept. A ticked *won*
counts as played. The play and its players are **one batch** (#39): the players' INSERT targets the item's newest play
and runs only if the INSERT before it made one (`changes() > 0`), so a refused play (a full item) leaves no players on
an older play — a test holds it. **Editable after**, on a page of its own (`/items/:id/plays/:playId/players`, a plain
form, linked as "Players" from each play on the item page and the plays page): it opens on who is there, and saving
replaces the play's seats in one batch (`setPlayPlayers()`). A removed member's seat shows as a row to keep or untick;
a form can drop one but never add one. Members' ids are checked by the INSERT (`EXISTS users`), so the route needs no
read for it.

**Who may.** Any member may set the players of any play: the log is the household's (#54), and who sat down isn't the
logger's alone to know. **Removing** a play is unchanged — whoever logged it, or an admin — and takes its seats with it.

**Stats where they are cheap: a game's tally.** Its page lists each person's plays and wins of that game — members,
guests by name, former members together — from one statement that rides in `playLog()`'s batch with the listed plays
and their players, so the item page and the Played swap cost no D1 call more (a test holds both). No leaderboard page,
nothing across games, and Year in review is left as it is.

**Private.** Players, winners and guests' names are in-app only. `playCount` stays the only thing published (#54):
nothing here is a key of `toPublicItem()`, `toGiftItem()` or `toConnectionItem()`, no trigger watches `play_players`,
so no feed, activity entry or outbox row can carry it. Inside the app a member is shown by username, as everywhere.
`test/privacy-canary.spec.ts` seats both members and a sentinel guest at a play and searches every outside surface.

**Portability.** The export's `plays` cell is extended, not replaced: a play with players carries them after a `|` —
`2026-09-14@asha|asha*,ravi,~Meera%20K,*` — members by username, a guest behind `~`, a member removed since as an empty
token, `*` after a winner; names percent-encoded, with `~` and `*` escaped by hand since `encodeURIComponent` leaves
them. A play without players is written byte for byte as before, and an old file (no `|`) imports exactly as it did.
An older Nalanda reading a new file takes everything after `@` as an unknown logger's name and gives the play to the
importer — the players are lost there, nothing else. On the way in a player is never "whoever imports": a name that
is a member's is that member in an admin's import (in a member's, only their own name is — #43's rule that an import
can't act in someone else's name); any other name stays at the table as a guest of that name; an empty token is an
unnamed seat. A record's plays bring no players. The players ride on each play's row of the export's existing
statement (a JSON subquery), so an export page is the same number of D1 calls.

**The trash** (#74) nests each play's players in its snapshot and restores them through the import's insert; a member
removed in between comes back as an unnamed seat (`who()`), and a snapshot from before players restores as it did.
`scripts/backup.mjs` backs `play_players` up after `plays`.

**Chosen without asking, overrulable:** the unnamed seat over a snapshotted name; 20 players; four blank guest rows;
a page for editing rather than an in-place swap; any member editing any play's players; no scores, positions, teams or
durations; guests not offered as suggestions from earlier plays; the tally on the item page only, capped at 30 people;
no change to /now or Year in review; an older version dropping players from a newer file rather than a new column
(one cell keeps a play and its players together, and `plays` is already mapped private everywhere).
