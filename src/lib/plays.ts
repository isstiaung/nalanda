// The household's play log (ARCH.md §16 #54): each time a board game was played or a record was put on, dated by the
// day. A play is the household's, not a person's, and nothing about an item's status depends on it. Pure functions:
// which items take plays, how a date is checked and shown, and the export's `plays` cell.
import type { MediaType } from '../db/schema';
import { cleanVisibleText, MAX_DISPLAY_NAME } from './names';
import { isIsoDate, latestReadDate } from './reads';

/** What gets a "Played" button: board games (a play log) and records (a listening log). Books have reads instead. */
export const PLAYABLE_TYPES: readonly MediaType[] = ['boardgame', 'vinyl'];
export const isPlayable = (mediaType: MediaType): boolean => PLAYABLE_TYPES.includes(mediaType);

/**
 * At most this many plays an item — a game played every day for thirteen years. The app stops logging past it and an
 * import keeps the first this many of a row, so no item's export cell or page can grow without bound.
 */
export const MAX_PLAYS_PER_ITEM = 5000;

/** How many of an item's plays its page lists, newest first; the rest are on its plays page. */
export const RECENT_PLAYS = 5;

/** Why a play can't be dated `on`, or null. Tomorrow is allowed, as for reads: a household east of UTC reaches it first. */
export function playDateProblem(on: string): string | null {
  if (!isIsoDate(on)) return 'Give the date a play was on, as a calendar date.';
  if (on > latestReadDate()) return 'A play can’t be dated in the future.';
  return null;
}

// ---------- players and winners (ARCH.md §16 #108) ----------

/** Only a board game's play has players: a record put on has listeners nobody counts. */
export const hasPlayers = (mediaType: MediaType): boolean => mediaType === 'boardgame';

/** At most this many players a play — a big party game's table, and what the form's rows and an export cell can hold. */
export const MAX_PLAYERS_PER_PLAY = 20;

/** A guest's name is as long as a member's display name may be, and cleaned the same way (src/lib/names.ts). */
export const MAX_GUEST_NAME = MAX_DISPLAY_NAME;
export const cleanGuestName = (raw: unknown): string | null => (typeof raw === 'string' ? cleanVisibleText(raw, MAX_GUEST_NAME) : null);

/**
 * What makes two spellings one guest: the name whatever its case, in any script. A play seats a guest once by it
 * (normalizePlayers) and a game's tally counts them by it (playLog) — the one folding, so the two can't disagree.
 */
export const guestKey = (name: string): string => name.toLowerCase();

/**
 * A player as stored: a member by id, or a guest by name — never both. Neither is a member removed since, kept so the
 * play still counts them: only an import or a restore writes one.
 */
export type PlayerDraft = { userId: number | null; name: string | null; won: boolean };

/**
 * Players as a play keeps them, in the order given (so an export and its import seat a table the same way): a member
 * once (a win on either mention counts), a guest once by name whatever its case, guests' names cleaned, a guest whose
 * name cleans away to nothing dropped, at most MAX_PLAYERS_PER_PLAY. Only a seat with no id and a null name is unnamed.
 */
export function normalizePlayers(players: PlayerDraft[]): PlayerDraft[] {
  const members = new Map<number, PlayerDraft>();
  const guests = new Map<string, PlayerDraft>();
  const out: PlayerDraft[] = [];
  const seat = <K,>(seen: Map<K, PlayerDraft>, key: K, made: PlayerDraft) => {
    const had = seen.get(key);
    if (had) had.won ||= made.won;
    else {
      seen.set(key, made);
      out.push(made);
    }
  };
  for (const p of players) {
    if (p.userId !== null) {
      if (Number.isSafeInteger(p.userId) && p.userId > 0) seat(members, p.userId, { userId: p.userId, name: null, won: !!p.won });
    } else if (p.name === null) {
      out.push({ userId: null, name: null, won: !!p.won });
    } else {
      const name = cleanGuestName(p.name);
      if (name !== null) seat(guests, guestKey(name), { userId: null, name, won: !!p.won });
    }
  }
  return out.slice(0, MAX_PLAYERS_PER_PLAY);
}

/** How many blank guest rows the players form offers beside the guests already there. */
export const GUEST_ROWS = 4;

/**
 * The players a form posted (a body parsed with `all`, so a repeated field is a list): `player` and `winner` are
 * members' ids (a ticked winner played, ticked or not) — whether each is a member is the INSERT's to check — each guest
 * row is `guest<n>` with `guestWon<n>` beside it, and `former<n>` keeps the n-th unnamed seat a play already had (a
 * member removed since), `formerWon<n>` its win: a form can keep or drop one, never add one, so only `formerSeats` count.
 */
export function playersFromForm(body: Record<string, unknown>, formerSeats = 0): PlayerDraft[] {
  const ids = (v: unknown): number[] =>
    (Array.isArray(v) ? v : v === undefined ? [] : [v])
      .map((x) => (typeof x === 'string' && /^\d{1,12}$/.test(x) ? Number(x) : 0))
      .filter((id) => id > 0);
  const winners = new Set(ids(body['winner']));
  const out: PlayerDraft[] = [...new Set([...ids(body['player']), ...winners])].map((userId) => ({ userId, name: null, won: winners.has(userId) }));
  for (let n = 0; n < MAX_PLAYERS_PER_PLAY + GUEST_ROWS; n++) {
    const name = cleanGuestName(body[`guest${n}`]);
    if (name !== null) out.push({ userId: null, name, won: body[`guestWon${n}`] !== undefined });
  }
  for (let n = 0; n < Math.min(formerSeats, MAX_PLAYERS_PER_PLAY); n++) {
    if (body[`former${n}`] !== undefined || body[`formerWon${n}`] !== undefined) out.push({ userId: null, name: null, won: body[`formerWon${n}`] !== undefined });
  }
  return normalizePlayers(out);
}

/** "once", then "N times". */
export const timesPlayed = (n: number): string => (n === 1 ? 'once' : `${n} times`);

// ---------- the export's `plays` cell ----------

/**
 * A player in the export (§16 #108): a member by username (`by`), a guest by name (`guest`), or — neither — a member
 * removed since.
 */
export type CellPlayer = { by?: string; guest?: string; won: boolean };
/** A play in the export: its date, who logged it — a username, null for a member removed since, or left out — and its players. */
export type CellPlay = { playedOn: string; by?: string | null; players?: CellPlayer[] };
/** A play on its way in, with who logged it as an id here: null for nobody, or left out for whoever imports it. */
export type PersonPlay = { playedOn: string; loggedBy?: number | null; players?: PlayerDraft[] };

// `~` marks a guest and `*` a win, and encodeURIComponent leaves both alone: a name's own are escaped by hand
const encodeName = (name: string) => encodeURIComponent(name).replace(/[~*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
const decodeName = (raw: string) => {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // not our encoding — typed by hand; take it as written
  }
};

const formatPlayer = (p: CellPlayer) => `${p.guest !== undefined ? `~${encodeName(p.guest)}` : p.by !== undefined ? encodeName(p.by) : ''}${p.won ? '*' : ''}`;

/**
 * `2026-09-14@asha;2026-09-20@` — oldest first, each date with who logged it, percent-encoded as the reads cell's
 * readers are (so no name can break the cell), empty for a member removed since.
 *
 * A play with players (§16 #108) carries them after a `|`: `2026-09-14@asha|asha*,ravi,~Meera%20K,*` — members by
 * username, a guest behind `~`, a member removed since as nothing at all, a winner with `*` after. A play without
 * players is written exactly as it was before players, so a file of them is byte for byte the old one.
 */
export function formatPlaysCell(plays: CellPlay[]): string {
  return plays
    .map((p) => {
      const logged = `${p.playedOn}${p.by === undefined ? '' : `@${p.by === null ? '' : encodeURIComponent(p.by)}`}`;
      return p.players?.length ? `${logged}|${p.players.map(formatPlayer).join(',')}` : logged;
    })
    .join(';');
}

/** The players part of a play's token back: at most MAX_PLAYERS_PER_PLAY, a guest with no name left dropped. */
function parsePlayers(part: string): CellPlayer[] {
  const out: CellPlayer[] = [];
  for (const raw of part.split(',')) {
    if (out.length === MAX_PLAYERS_PER_PLAY) break;
    let token = raw.trim();
    const won = token.endsWith('*');
    if (won) token = token.slice(0, -1);
    if (token.startsWith('~')) {
      const guest = cleanGuestName(decodeName(token.slice(1)));
      if (guest !== null) out.push({ guest, won });
    } else if (token) {
      out.push({ by: decodeName(token), won });
    } else {
      out.push({ won }); // a member removed since
    }
  }
  return out;
}

/**
 * A `plays` cell back into plays. A part that isn't a calendar date — or is one in the future — is dropped and the rest
 * kept; at most MAX_PLAYS_PER_ITEM. No `@` names nobody (the importer's), an empty name a former member. Names stay
 * names here: the importer knows its members (attributePeople in csv.ts). Players follow a `|` (formatPlaysCell); a
 * file from before them has none.
 */
export function parsePlaysCell(cell: string | null | undefined): CellPlay[] {
  const out: CellPlay[] = [];
  const latest = latestReadDate();
  for (const part of (cell ?? '').split(';')) {
    const whole = part.trim();
    if (!whole) continue;
    const bar = whole.indexOf('|');
    const token = bar < 0 ? whole : whole.slice(0, bar).trim();
    const players = bar < 0 ? [] : parsePlayers(whole.slice(bar + 1));
    const extra = players.length ? { players } : {};
    const at = token.indexOf('@');
    const playedOn = (at < 0 ? token : token.slice(0, at)).trim();
    if (!isIsoDate(playedOn) || playedOn > latest) continue;
    if (at < 0) {
      out.push({ playedOn, ...extra });
    } else {
      const raw = token.slice(at + 1).trim();
      let by: string | null = null;
      if (raw) {
        try {
          by = decodeURIComponent(raw);
        } catch {
          by = raw; // not our encoding — typed by hand; take it as written
        }
      }
      out.push({ playedOn, by, ...extra });
    }
    if (out.length === MAX_PLAYS_PER_ITEM) break;
  }
  return out;
}
