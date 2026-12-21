// Players and winners on a play (ARCH.md §16 #108): who sat down to a board game — members, and guests typed by hand —
// and who won; optional at logging, editable after by anyone in the household; a game's tally of plays and wins;
// the CSV round trip (and a file from before players), the trash, a member's removal; and that none of it is published.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import { createConnectionView } from '../src/db/federation';
import {
  createItem,
  createLibrary,
  createShare,
  deleteUser,
  getPlay,
  getTrash,
  listMembersWithKeys,
  listTrash,
  logPlay,
  memberKeys,
  playLog,
  restoreFromTrash,
  setPlayPlayers,
  TRASH_SEATS_BYTES,
  trashItems,
  type TrashPayload,
} from '../src/db/queries';
import type { Item, MediaType } from '../src/db/schema';
import type { Bindings } from '../src/env';
import { budgeted } from '../src/federation/budget';
import { toConnectionItem } from '../src/federation/items';
import { clearSharedViewsCache } from '../src/federation/routes';
import {
  formatPlaysCell,
  MAX_GUEST_NAME,
  MAX_PLAYERS_PER_PLAY,
  MAX_PLAYS_PER_ITEM,
  normalizePlayers,
  parsePlaysCell,
  playersFromForm,
  type PlayerDraft,
} from '../src/lib/plays';
import { newShareToken, toGiftItem, toPublicItem } from '../src/lib/share';
import { clearSharePageCache } from '../src/routes/share';
import app from '../src/index';
import { connectPeer, instanceA, makeKeys, makePeer, setUpA } from './federation-helpers';
import { as, html, member, rows, type Member } from './member-helpers';

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

async function thing(by: Member | null, mediaType: MediaType, values: Partial<Item> = {}): Promise<Item> {
  return createItem(env.DB, {
    libraryId: values.libraryId ?? (await createLibrary(env.DB, 'Games and records')).id,
    mediaType,
    title: mediaType === 'vinyl' ? 'Kind of Blue' : mediaType === 'book' ? 'The Dispossessed' : 'Azul',
    details: '{}',
    addedBy: by?.id ?? null,
    ...values,
  });
}

type Seat = { userId: number | null; name: string | null; won: number };
const seatsOf = (itemId: number) =>
  rows<Seat & { playedOn: string }>(
    `SELECT p.played_on AS playedOn, pp.user_id AS userId, pp.name, pp.won FROM play_players pp JOIN plays p ON p.id = pp.play_id
     WHERE p.item_id = ?1 ORDER BY p.played_on, p.id, pp.id`,
    itemId,
  );
const playIds = async (itemId: number) => (await rows<{ id: number }>('SELECT id FROM plays WHERE item_id = ?1 ORDER BY id', itemId)).map((r) => r.id);

const m = (who: Member, won = false): PlayerDraft => ({ userId: who.id, name: null, won });
const guest = (name: string, won = false): PlayerDraft => ({ userId: null, name, won });

/** A form post with repeated fields, which `as()`'s plain record can't carry. */
async function post(who: Member, path: string, fields: Array<[string, string]>, htmx = false): Promise<Response> {
  const headers: Record<string, string> = { origin: 'http://nalanda.test', cookie: who.cookie, 'content-type': 'application/x-www-form-urlencoded' };
  if (htmx) headers['HX-Request'] = 'true';
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`http://nalanda.test${path}`, { method: 'POST', headers, body: new URLSearchParams(fields).toString(), redirect: 'manual' }), env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

async function household() {
  const asha = await member('asha', 'admin');
  const ravi = await member('ravi');
  const mira = await member('mira');
  const game = await thing(asha, 'boardgame');
  return { asha, ravi, mira, game };
}

beforeEach(() => {
  clearSharePageCache();
  clearSharedViewsCache();
});

// ---------- the rules, as pure functions ----------

describe('players, normalised', () => {
  it('keep a member once and a guest once whatever the case, a win on either mention counting', () => {
    expect(
      normalizePlayers([
        { userId: 3, name: 'ignored', won: false },
        guest('  Meera   K '),
        { userId: 3, name: null, won: true },
        guest('meera k', true),
        guest('   '),
        { userId: 0, name: null, won: true },
        { userId: -4, name: null, won: true },
      ]),
    ).toEqual([
      { userId: 3, name: null, won: true },
      { userId: null, name: 'Meera K', won: true }, // and a guest whose name is blank is nobody
    ]);
    // the order given is the order kept; only a null name is an unnamed seat
    expect(normalizePlayers([guest('B'), { userId: null, name: null, won: true }, { userId: 2, name: null, won: false }])).toEqual([
      { userId: null, name: 'B', won: false },
      { userId: null, name: null, won: true },
      { userId: 2, name: null, won: false },
    ]);
  });

  it('cap a guest’s name and a play’s players', () => {
    const long = normalizePlayers([guest('x'.repeat(MAX_GUEST_NAME + 30))]);
    expect([...long[0]!.name!]).toHaveLength(MAX_GUEST_NAME);
    const many = normalizePlayers(Array.from({ length: MAX_PLAYERS_PER_PLAY + 9 }, (_, i) => guest(`Guest ${i}`)));
    expect(many).toHaveLength(MAX_PLAYERS_PER_PLAY);
  });

  it('read a form: ticked members, a ticked winner counting as played, guest rows, and only the former seats a play had', () => {
    expect(
      playersFromForm({ player: ['3', '5', 'x', '5'], winner: '7', guest0: ' Meera ', guestWon0: '1', guest1: '', guestWon1: '1', guest2: 'Arun', former0: '1', formerWon1: '1' }, 1),
    ).toEqual([
      { userId: 3, name: null, won: false },
      { userId: 5, name: null, won: false },
      { userId: 7, name: null, won: true },
      { userId: null, name: 'Meera', won: true },
      { userId: null, name: 'Arun', won: false },
      { userId: null, name: null, won: false },
    ]);
    // no former seat to keep: a hand-made `former0` adds nothing
    expect(playersFromForm({ former0: '1', formerWon0: '1' })).toEqual([]);
    expect(playersFromForm({})).toEqual([]);
  });
});

// ---------- logging ----------

describe('Played, with who played', () => {
  it('stays one tap: no players sent, none kept — and the form offers them closed, for a board game only', async () => {
    const { asha, ravi, game } = await household();
    const record = await thing(asha, 'vinyl', { libraryId: game.libraryId });
    const page = await html(ravi, `/items/${game.id}`);
    expect(page).toContain('<details class="play-who"><summary>Who played?</summary>');
    expect(page).not.toContain('<details class="play-who" open');
    expect(page).toContain(`<input type="checkbox" name="player" value="${asha.id}" aria-label="asha played"/>`);
    expect(page).toContain(`<input type="checkbox" name="winner" value="${ravi.id}" aria-label="ravi won"/>`);
    expect(page).toContain('aria-label="Guest 1’s name"');
    expect(await html(ravi, `/items/${record.id}`)).not.toContain('play-who');

    expect((await as(ravi, `/items/${game.id}/plays`, { body: {}, htmx: true })).status).toBe(200);
    expect(await seatsOf(game.id)).toEqual([]);
  });

  it('keeps the players and winners sent with it, in the play’s own batch', async () => {
    const { asha, ravi, mira, game } = await household();
    const res = await post(
      ravi,
      `/items/${game.id}/plays`,
      [['date', daysAgo(2)], ['player', String(asha.id)], ['player', String(ravi.id)], ['winner', String(ravi.id)], ['winner', String(mira.id)], ['guest0', 'Meera'], ['guest1', 'Arun'], ['guestWon1', '1']],
      true,
    );
    expect(res.status).toBe(200);
    expect(await seatsOf(game.id)).toEqual([
      { playedOn: daysAgo(2), userId: asha.id, name: null, won: 0 },
      { playedOn: daysAgo(2), userId: ravi.id, name: null, won: 1 },
      { playedOn: daysAgo(2), userId: mira.id, name: null, won: 1 }, // a winner played
      { playedOn: daysAgo(2), userId: null, name: 'Meera', won: 0 },
      { playedOn: daysAgo(2), userId: null, name: 'Arun', won: 1 },
    ]);
    const section = await res.text();
    expect(section).toContain('<span class="play-players">asha, <strong>ravi</strong> <span class="play-won">won</span>, <strong>mira</strong> <span class="play-won">won</span>, Meera, <strong>Arun</strong> <span class="play-won">won</span></span>');
  });

  it('puts them on the play just logged, never an older one — and nowhere when the play is refused', async () => {
    const { asha, ravi, game } = await household();
    expect(await logPlay(env.DB, game.id, daysAgo(9), asha.id)).toBe(true);
    expect(await logPlay(env.DB, game.id, daysAgo(1), ravi.id, [m(ravi, true)])).toBe(true);
    const [older, newer] = await playIds(game.id);
    expect(await rows('SELECT play_id AS playId FROM play_players')).toEqual([{ playId: newer }]);

    // full: the play is refused, and its players must not land on the newest play there is
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
       INSERT INTO plays (item_id, played_on, logged_by) SELECT ?1, '2020-01-01', NULL FROM n`,
    )
      .bind(game.id, MAX_PLAYS_PER_ITEM - 2)
      .run();
    expect(await logPlay(env.DB, game.id, daysAgo(0), asha.id, [m(asha, true), guest('Late')])).toBe(false);
    expect(await rows('SELECT play_id AS playId FROM play_players')).toEqual([{ playId: newer }]);
    void older;
  });

  it('gives a record’s play no players, and a book nothing at all, whatever a hand-made request says', async () => {
    const { asha, ravi, game } = await household();
    const record = await thing(asha, 'vinyl', { libraryId: game.libraryId });
    const book = await thing(asha, 'book', { libraryId: game.libraryId });
    await post(ravi, `/items/${record.id}/plays`, [['player', String(ravi.id)], ['guest0', 'Meera']]);
    expect(await playIds(record.id)).toHaveLength(1);
    // and under the route: the statement refuses for itself
    expect(await logPlay(env.DB, record.id, daysAgo(1), ravi.id, [m(ravi), guest('Meera')])).toBe(true);
    expect(await logPlay(env.DB, book.id, daysAgo(1), ravi.id, [m(ravi)])).toBe(false);
    const [recordPlay] = await playIds(record.id);
    await setPlayPlayers(env.DB, record.id, recordPlay!, [m(ravi)]);
    expect(await rows('SELECT * FROM play_players')).toEqual([]);
    expect(await html(ravi, `/items/${record.id}`)).not.toContain('/players');
    expect((await as(ravi, `/items/${record.id}/plays/${recordPlay}/players`)).status).toBe(400);
    expect((await post(ravi, `/items/${record.id}/plays/${recordPlay}/players`, [['player', String(ravi.id)]])).status).toBe(400);
  });

  it('seats only members who exist: an id that is nobody’s is dropped, the rest kept', async () => {
    const { asha, ravi, game } = await household();
    await post(ravi, `/items/${game.id}/plays`, [['player', String(asha.id)], ['player', '987654'], ['winner', '987655']]);
    expect((await seatsOf(game.id)).map((s) => s.userId)).toEqual([asha.id]);
  });
});

// ---------- editing afterwards ----------

describe('a play’s players page', () => {
  it('opens on who is there, saves what is ticked and typed, and comes back to the game', async () => {
    const { asha, ravi, mira, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(3), asha.id, [m(asha, true), guest('Meera')]);
    const [playId] = await playIds(game.id);
    const item = await html(mira, `/items/${game.id}`);
    expect(item).toContain(`<a href="/items/${game.id}/plays/${playId}/players" class="play-edit" aria-label="Players of the play of `);

    const form = await html(mira, `/items/${game.id}/plays/${playId}/players`);
    expect(form).toContain('<h1>Who played</h1>');
    // the page's heading already says it: the fields' legend is a screen reader's alone here, and in sight on the log form
    expect(form).toContain('<legend class="sr-only">Who played</legend>');
    expect(form).toContain(`name="player" value="${asha.id}" checked="" aria-label="asha played"`);
    expect(form).toContain(`name="winner" value="${asha.id}" checked="" aria-label="asha won"`);
    expect(form).toContain(`name="player" value="${ravi.id}" aria-label="ravi played"`);
    expect(form).toContain('name="guest0" value="Meera"');
    expect(form).toContain('name="guest4" value=""'); // the guest there, and four blank rows
    expect(form).not.toContain('name="guest5"');

    // a member who didn't log the play may set its players: the log is the household's
    const res = await post(mira, `/items/${game.id}/plays/${playId}/players`, [['player', String(ravi.id)], ['player', String(mira.id)], ['winner', String(mira.id)], ['guest0', 'Meera'], ['guestWon0', '1'], ['guest1', 'Arun']]);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`/items/${game.id}#plays`);
    expect((await seatsOf(game.id)).map(({ userId, name, won }) => ({ userId, name, won }))).toEqual([
      { userId: ravi.id, name: null, won: 0 },
      { userId: mira.id, name: null, won: 1 },
      { userId: null, name: 'Meera', won: 1 },
      { userId: null, name: 'Arun', won: 0 },
    ]);
    // and clearing every box clears the play's players
    await post(mira, `/items/${game.id}/plays/${playId}/players`, []);
    expect(await seatsOf(game.id)).toEqual([]);
  });

  it('comes back to the plays page it was opened from, and nowhere else', async () => {
    const { asha, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(3), asha.id);
    const [playId] = await playIds(game.id);
    const all = await html(asha, `/items/${game.id}/plays`);
    expect(all).toContain(`href="/items/${game.id}/plays/${playId}/players?back=plays"`);
    expect(await html(asha, `/items/${game.id}/plays/${playId}/players?back=plays`)).toContain('<input type="hidden" name="back" value="plays"/>');
    const back = await post(asha, `/items/${game.id}/plays/${playId}/players`, [['back', 'plays?page=2']]);
    expect(back.headers.get('location')).toBe(`/items/${game.id}/plays?page=2`);
    const elsewhere = await post(asha, `/items/${game.id}/plays/${playId}/players`, [['back', '//evil.example']]);
    expect(elsewhere.headers.get('location')).toBe(`/items/${game.id}#plays`);
    expect(await html(asha, `/items/${game.id}/plays/${playId}/players?back=${encodeURIComponent('"><script>x')}`)).not.toContain('name="back"');
  });

  it('is a 404 for a play of another item, or none; signed out it is the login page; and a guest’s name is escaped', async () => {
    const { asha, ravi, game } = await household();
    const other = await thing(asha, 'boardgame', { libraryId: game.libraryId, title: 'Other game' });
    await logPlay(env.DB, game.id, daysAgo(3), asha.id);
    const [playId] = await playIds(game.id);
    expect((await as(ravi, `/items/${other.id}/plays/${playId}/players`)).status).toBe(404);
    expect((await as(ravi, `/items/${game.id}/plays/999999/players`)).status).toBe(404);
    expect((await post(ravi, `/items/${other.id}/plays/${playId}/players`, [['guest0', 'Wrong game']])).status).toBe(404);
    // the statement holds the same line under the route
    await setPlayPlayers(env.DB, other.id, playId!, [guest('Wrong game')]);
    expect(await seatsOf(game.id)).toEqual([]);
    const out = await as(null, `/items/${game.id}/plays/${playId}/players`);
    expect(out.status).toBe(302);
    expect(out.headers.get('location')).toBe('/login');
    // a cross-site post is refused before anything is read
    const ctx = createExecutionContext();
    const csrf = await app.fetch(
      new Request(`http://nalanda.test/items/${game.id}/plays/${playId}/players`, { method: 'POST', headers: { origin: 'http://evil.example', cookie: ravi.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'guest0=Mallory' }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(csrf.status).toBe(403);
    expect(await seatsOf(game.id)).toEqual([]);

    await setPlayPlayers(env.DB, game.id, playId!, [guest('<b>Bo</b> & "Co"', true)]);
    const page = await html(ravi, `/items/${game.id}`);
    expect(page).not.toContain('<b>Bo</b>');
    expect(page).toContain('&lt;b&gt;Bo&lt;/b&gt; &amp; &quot;Co&quot;');
    expect(await html(ravi, `/items/${game.id}/plays/${playId}/players`)).toContain('value="&lt;b&gt;Bo&lt;/b&gt; &amp; &quot;Co&quot;"');
  });

  it('removing a play is still its logger’s or an admin’s, and takes its players with it', async () => {
    const { asha, ravi, mira, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(3), ravi.id, [m(ravi), m(mira, true)]);
    const [playId] = await playIds(game.id);
    expect((await as(mira, `/items/${game.id}/plays/${playId}/delete`, { body: {}, htmx: true })).status).toBe(403);
    expect(await seatsOf(game.id)).toHaveLength(2);
    expect((await as(asha, `/items/${game.id}/plays/${playId}/delete`, { body: {}, htmx: true })).status).toBe(200);
    expect(await rows('SELECT * FROM play_players')).toEqual([]);
  });
});

// ---------- the tally ----------

describe('a game’s tally', () => {
  it('counts each person’s plays and wins over every play, a guest by name whatever the case', async () => {
    const { asha, ravi, mira, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(30), asha.id, [m(asha, true), m(ravi), guest('Meera')]);
    await logPlay(env.DB, game.id, daysAgo(20), asha.id, [m(asha), m(ravi, true), guest('meera', true)]);
    await logPlay(env.DB, game.id, daysAgo(10), asha.id, [m(asha, true), m(ravi, true)]);
    await logPlay(env.DB, game.id, daysAgo(5), asha.id); // a play with nobody named counts for no one
    const other = await thing(asha, 'boardgame', { libraryId: game.libraryId, title: 'Other game' });
    await logPlay(env.DB, other.id, daysAgo(5), asha.id, [m(mira, true)]);

    const log = await playLog(env.DB, game.id, 5, 0, true);
    expect(log.count).toBe(4);
    expect(log.tally).toEqual([
      { userId: asha.id, name: null, plays: 3, wins: 2 },
      { userId: ravi.id, name: null, plays: 3, wins: 2 },
      { userId: null, name: 'Meera', plays: 2, wins: 1 },
    ]);
    expect((await playLog(env.DB, game.id)).tally).toEqual([]); // only when asked: the plays page doesn't

    const page = await html(mira, `/items/${game.id}`);
    expect(page).toContain('<caption class="sr-only">Plays and wins of this game, by player</caption>');
    expect(page).toContain('<th scope="row">asha</th><td class="num mono">3</td><td class="num mono">2</td>');
    expect(page).toContain('<th scope="row">Meera</th><td class="num mono">2</td><td class="num mono">1</td>');
    expect(await html(mira, `/items/${other.id}`)).toContain('<th scope="row">mira</th><td class="num mono">1</td><td class="num mono">1</td>');
    // no table until someone is named
    const quiet = await thing(asha, 'boardgame', { libraryId: game.libraryId, title: 'Quiet game' });
    await logPlay(env.DB, quiet.id, daysAgo(5), asha.id);
    expect(await html(mira, `/items/${quiet.id}`)).not.toContain('play-tally');
  });

  it('counts a guest once whatever the case in any script, as a play seats them — and a removed member’s seats together', async () => {
    const { asha, ravi, game } = await household();
    // within one play the two spellings are one seat (normalizePlayers); across plays they were two rows of the tally
    expect(normalizePlayers([guest('Élan'), guest('élan', true)])).toEqual([guest('Élan', true)]);
    await logPlay(env.DB, game.id, daysAgo(30), asha.id, [guest('élan', true), m(ravi)]);
    await logPlay(env.DB, game.id, daysAgo(20), asha.id, [guest('Élan'), m(ravi)]);
    await logPlay(env.DB, game.id, daysAgo(10), asha.id, [guest('ÉLAN', true), guest('Ωmega')]);
    await logPlay(env.DB, game.id, daysAgo(5), asha.id, [guest('ωmega', true)]);
    expect((await playLog(env.DB, game.id, 5, 0, true)).tally).toEqual([
      { userId: null, name: 'ÉLAN', plays: 3, wins: 2 }, // the first spelling in code-point order, as before
      { userId: null, name: 'Ωmega', plays: 2, wins: 1 },
      { userId: ravi.id, name: null, plays: 2, wins: 0 },
    ]);
    expect(await deleteUser(env.DB, ravi.id, asha.id)).toBe(true);
    expect((await playLog(env.DB, game.id, 5, 0, true)).tally).toContainEqual({ userId: null, name: null, plays: 2, wins: 0 });
  });

  it('is a board game’s only, on the page and in the swaps alike: a game turned record shows none, one handler, two renders', async () => {
    const { asha, ravi, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(10), asha.id, [m(asha, true), m(ravi)]);
    expect(await html(asha, `/items/${game.id}`)).toContain('play-tally');
    // its type changed by an edit: the seats stay in the database, and the record's page shows no tally of them
    await env.DB.prepare(`UPDATE items SET media_type = 'vinyl' WHERE id = ?1`).bind(game.id).run();
    expect(await html(asha, `/items/${game.id}`)).not.toContain('play-tally');
    // "Played" and "Remove", swapped in by htmx, render the section the page does
    const played = await post(asha, `/items/${game.id}/plays`, [], true);
    expect(played.status).toBe(200);
    const swapped = await played.text();
    expect(swapped).toContain('id="plays"');
    expect(swapped).not.toContain('play-tally');
    const [newest] = (await playIds(game.id)).slice(-1);
    const removed = await post(asha, `/items/${game.id}/plays/${newest}/delete`, [], true);
    expect(removed.status).toBe(200);
    expect(await removed.text()).not.toContain('play-tally');
  });

  it('costs the item page and the Played swap no D1 call more', async () => {
    const { asha, ravi, game } = await household();
    const calls = async (path: string, init?: RequestInit) => {
      const budget = { left: 1000 };
      const ctx = createExecutionContext();
      const res = await app.fetch(
        new Request(`http://nalanda.test${path}`, { ...init, headers: { cookie: asha.cookie, origin: 'http://nalanda.test', ...(init?.headers as Record<string, string>) } }),
        { ...env, DB: budgeted(env.DB, budget) } as Bindings,
        ctx,
      );
      await waitOnExecutionContext(ctx);
      await res.text();
      expect(res.status).toBe(200);
      return 1000 - budget.left;
    };
    const bare = await calls(`/items/${game.id}`);
    for (let i = 0; i < 8; i++) await logPlay(env.DB, game.id, daysAgo(i + 1), asha.id, [m(asha, i % 2 === 0), m(ravi), guest(`Guest ${i}`)]);
    expect(await calls(`/items/${game.id}`)).toBe(bare);
    const form = { method: 'POST', headers: { 'HX-Request': 'true', 'content-type': 'application/x-www-form-urlencoded' } };
    const plain = await calls(`/items/${game.id}/plays`, { ...form, body: '' });
    expect(await calls(`/items/${game.id}/plays`, { ...form, body: `player=${asha.id}&winner=${asha.id}&guest0=Meera` })).toBe(plain);
  });
});

// ---------- a member removed ----------

describe('removing a member', () => {
  it('keeps their seat and their win, unnamed — no name is copied anywhere — and the form can keep or drop it', async () => {
    const { asha, ravi, mira, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(4), asha.id, [m(asha), m(ravi, true), guest('Meera')]);
    const [playId] = await playIds(game.id);
    await deleteUser(env.DB, ravi.id);
    expect((await seatsOf(game.id)).map(({ userId, name, won }) => ({ userId, name, won }))).toEqual([
      { userId: asha.id, name: null, won: 0 },
      { userId: null, name: null, won: 1 },
      { userId: null, name: 'Meera', won: 0 },
    ]);
    const page = await html(mira, `/items/${game.id}`);
    expect(page).toContain('asha, <strong>Former member</strong> <span class="play-won">won</span>, Meera');
    expect(page).toContain('<th scope="row">Former members</th><td class="num mono">1</td><td class="num mono">1</td>');
    expect(page).not.toContain('ravi');

    // a new member given the freed id is not in that seat
    const newcomer = await member('newcomer');
    expect((await getPlay(env.DB, game.id, playId!))!.players.map((p) => p.userId)).not.toContain(newcomer.id);

    const form = await html(mira, `/items/${game.id}/plays/${playId}/players`);
    expect(form).toContain('name="former0" value="1" checked="" aria-label="Former member 1 played"');
    expect(form).toContain('name="formerWon0" value="1" checked="" aria-label="Former member 1 won"');
    // saved with the seat still ticked: it stays, with its win
    await post(mira, `/items/${game.id}/plays/${playId}/players`, [['player', String(asha.id)], ['former0', '1'], ['formerWon0', '1'], ['guest0', 'Meera']]);
    expect((await seatsOf(game.id)).filter((s) => s.userId === null && s.name === null)).toEqual([{ playedOn: daysAgo(4), userId: null, name: null, won: 1 }]);
    // unticked: it goes; and no form can add one a play didn't have
    await post(mira, `/items/${game.id}/plays/${playId}/players`, [['player', String(asha.id)]]);
    await post(mira, `/items/${game.id}/plays/${playId}/players`, [['player', String(asha.id)], ['former0', '1'], ['former1', '1']]);
    expect((await seatsOf(game.id)).map((s) => s.userId)).toEqual([asha.id]);
  });
});

// ---------- the CSV ----------

function parseCsv(text: string): Array<Record<string, string>> {
  const out: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      out.push(row);
      row = [];
      field = '';
    } else field += ch;
  }
  if (field || row.length) out.push([...row, field]);
  const [header, ...body] = out;
  return body.filter((r) => r.some(Boolean)).map((r) => Object.fromEntries(header!.map((h, i) => [h, r[i] ?? ''])));
}

describe('players in the export and import', () => {
  const exported = async (who: Member) => parseCsv(await (await as(who, '/export.csv?after=0')).text());

  it('the cell: players after a bar, a guest behind ~, a winner with *, a former member as nothing — and a play without any exactly as before', () => {
    const plays = [
      { playedOn: '2025-01-01', by: 'asha', players: [{ by: 'asha', won: true }, { by: 'ravi', won: false }, { guest: 'Meera K', won: false }, { won: true }] },
      { playedOn: '2025-02-02', by: null },
      { playedOn: '2025-03-03', players: [{ guest: '~odd*name, a|b;c@d', won: true }, { by: 'r*~vi', won: false }] },
    ];
    const cell = formatPlaysCell(plays);
    expect(cell).toBe('2025-01-01@asha|asha*,ravi,~Meera%20K,*;2025-02-02@;2025-03-03|~%7Eodd%2Aname%2C%20a%7Cb%3Bc%40d*,r%2A%7Evi');
    expect(parsePlaysCell(cell)).toEqual(plays);
    // a former member alone, not a winner: one empty token
    expect(parsePlaysCell('2025-01-01@asha|')).toEqual([{ playedOn: '2025-01-01', by: 'asha', players: [{ won: false }] }]);
    // an old file's cell reads exactly as it did
    expect(parsePlaysCell('2025-01-01@asha;2025-03-01;2025-04-01@')).toEqual([{ playedOn: '2025-01-01', by: 'asha' }, { playedOn: '2025-03-01' }, { playedOn: '2025-04-01', by: null }]);
    expect(formatPlaysCell([{ playedOn: '2025-01-01', by: 'asha', players: [] }])).toBe('2025-01-01@asha');
    // more players than a play holds are cut; a guest with no name left is dropped
    expect(parsePlaysCell(`2025-01-01|${Array.from({ length: 40 }, (_, i) => `~g${i}`).join(',')}`)[0]!.players).toHaveLength(MAX_PLAYERS_PER_PLAY);
    expect(parsePlaysCell('2025-01-01|~%20,asha')).toEqual([{ playedOn: '2025-01-01', players: [{ by: 'asha', won: false }] }]);
  });

  it('round-trip through an admin’s export and import: members by name, guests, winners, a former member’s seat', async () => {
    const { asha, ravi, mira, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(40), ravi.id, [m(asha, true), m(ravi), m(mira), guest('Meera K', true)]);
    await logPlay(env.DB, game.id, daysAgo(30), asha.id);
    await logPlay(env.DB, game.id, daysAgo(20), asha.id, [m(mira, true), guest('Arun')]);
    await deleteUser(env.DB, mira.id);
    const csv = await exported(asha);
    const cell = csv.find((r) => r.title === 'Azul')!.plays!;
    expect(cell).toBe(`${daysAgo(40)}@ravi|asha*,ravi,,~Meera%20K*;${daysAgo(30)}@asha;${daysAgo(20)}@asha|*,~Arun`);

    const target = await createLibrary(env.DB, 'Restored');
    expect(await (await as(asha, '/api/import', { json: { libraryId: target.id, rows: csv } })).json()).toMatchObject({ inserted: 1 });
    const [copy] = await rows<{ id: number }>('SELECT id FROM items WHERE library_id = ?1', target.id);
    expect(await seatsOf(copy!.id)).toEqual(await seatsOf(game.id));
    expect(await seatsOf(copy!.id)).toEqual([
      { playedOn: daysAgo(40), userId: asha.id, name: null, won: 1 },
      { playedOn: daysAgo(40), userId: ravi.id, name: null, won: 0 },
      { playedOn: daysAgo(40), userId: null, name: null, won: 0 },
      { playedOn: daysAgo(40), userId: null, name: 'Meera K', won: 1 },
      { playedOn: daysAgo(20), userId: null, name: null, won: 1 },
      { playedOn: daysAgo(20), userId: null, name: 'Arun', won: 0 },
    ]);
    // and the export of the copy is the same cell
    const again = (await exported(asha)).filter((r) => r.title === 'Azul').map((r) => r.plays);
    expect(again).toEqual([cell, cell]);
  });

  it('a name that is no member’s here stays at the table as a guest; a member’s import seats only themselves by name', async () => {
    const { asha, ravi, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(50), asha.id);
    const [template] = await exported(asha); // a Nalanda export's row, its plays cell rewritten by hand
    const row = (plays: string) => ({ ...template, plays });
    const target = await createLibrary(env.DB, 'Imports');
    await as(asha, '/api/import', { json: { libraryId: target.id, rows: [row(`${daysAgo(9)}@nobody|asha*,stranger,ravi`)] } });
    await as(ravi, '/api/import', { json: { libraryId: target.id, rows: [row(`${daysAgo(8)}@asha|asha*,ravi,~Meera`)] } });
    const seats = await rows<Seat & { playedOn: string }>(
      `SELECT p.played_on AS playedOn, pp.user_id AS userId, pp.name, pp.won FROM play_players pp JOIN plays p ON p.id = pp.play_id
       JOIN items i ON i.id = p.item_id WHERE i.library_id = ?1 ORDER BY p.played_on, pp.id`,
      target.id,
    );
    expect(seats).toEqual([
      { playedOn: daysAgo(9), userId: asha.id, name: null, won: 1 },
      { playedOn: daysAgo(9), userId: null, name: 'stranger', won: 0 },
      { playedOn: daysAgo(9), userId: ravi.id, name: null, won: 0 },
      // ravi's own import: he is himself; asha is a name at the table, not a seat he can put her in
      { playedOn: daysAgo(8), userId: null, name: 'asha', won: 1 },
      { playedOn: daysAgo(8), userId: ravi.id, name: null, won: 0 },
      { playedOn: daysAgo(8), userId: null, name: 'Meera', won: 0 },
    ]);
    void game;
  });

  it('a record’s plays bring no players, and a file from before players imports as it always did', async () => {
    const { asha, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(3), asha.id);
    const old = await exported(asha);
    expect(old.find((r) => r.title === 'Azul')!.plays).toBe(`${daysAgo(3)}@asha`); // byte for byte the old cell
    const target = await createLibrary(env.DB, 'Imports');
    const res = await as(asha, '/api/import', {
      json: { libraryId: target.id, rows: [...old, { ...old[0], title: 'A record', media_type: 'vinyl', plays: `${daysAgo(2)}@asha|asha*,~Meera` }] },
    });
    expect(await res.json()).toMatchObject({ inserted: 2 });
    expect(await rows('SELECT count(*) AS n FROM plays p JOIN items i ON i.id = p.item_id WHERE i.library_id = ?1', target.id)).toEqual([{ n: 2 }]);
    expect(await rows('SELECT * FROM play_players')).toEqual([]);
  });
});

// ---------- the trash ----------

describe('the trash', () => {
  it('snapshots a deleted game’s players with its plays, and a restore brings them back — a member removed since unnamed', async () => {
    const { asha, ravi, mira, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(12), asha.id, [m(asha, true), m(ravi), guest('Meera')]);
    await logPlay(env.DB, game.id, daysAgo(6), asha.id);
    await logPlay(env.DB, game.id, daysAgo(2), ravi.id, [m(mira, true), guest('Arun', true)]);
    const before = await seatsOf(game.id);
    expect(await trashItems(env.DB, [game.id], { id: asha.id, sessionKey: asha.sessionKey })).toMatchObject({ trashed: 1 });
    expect(await rows('SELECT * FROM play_players')).toEqual([]);
    const [trashed] = await listTrash(env.DB);
    const payload = JSON.parse((await getTrash(env.DB, trashed!.id))!.payload) as TrashPayload;
    expect(payload.plays.map((p) => p.players)).toEqual([
      [{ userId: asha.id, name: null, won: 1 }, { userId: ravi.id, name: null, won: 0 }, { userId: null, name: 'Meera', won: 0 }],
      [],
      [{ userId: mira.id, name: null, won: 1 }, { userId: null, name: 'Arun', won: 1 }],
    ]);

    await deleteUser(env.DB, mira.id);
    const outcome = await restoreFromTrash(env.DB, trashed!.id, memberKeys(await listMembersWithKeys(env.DB)));
    if ('refused' in outcome) throw new Error(outcome.refused);
    const after = await seatsOf(outcome.id);
    // the same seats in the same order, but mira's is nobody's now
    expect(after).toEqual([
      ...before.slice(0, 3),
      { playedOn: daysAgo(2), userId: null, name: null, won: 1 },
      { playedOn: daysAgo(2), userId: null, name: 'Arun', won: 1 },
    ]);
  });

  it('brings back a much-played game’s seats, more than one statement carries', async () => {
    const { asha, ravi, game } = await household();
    // 1,300 plays, each with both members and a guest: 3,900 seats, two statements' worth on the way back
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1300)
       INSERT INTO plays (item_id, played_on, logged_by) SELECT ?1, date(?2, '-' || i || ' days'), ?3 FROM n`,
    )
      .bind(game.id, daysAgo(0), asha.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO play_players (play_id, user_id, name, won)
       SELECT p.id, s.u, s.n, (p.id + s.k) % 2 FROM plays p
       JOIN (SELECT 0 AS k, ?2 AS u, NULL AS n UNION ALL SELECT 1, ?3, NULL UNION ALL SELECT 2, NULL, 'Meera') s
       WHERE p.item_id = ?1 ORDER BY p.id, s.k`,
    )
      .bind(game.id, asha.id, ravi.id)
      .run();
    const strip = (seats: Awaited<ReturnType<typeof seatsOf>>) => seats.map((s) => `${s.playedOn} ${s.userId} ${s.name} ${s.won}`);
    const before = strip(await seatsOf(game.id));
    expect(before).toHaveLength(3900);
    await trashItems(env.DB, [game.id], { id: asha.id, sessionKey: asha.sessionKey });
    const [trashed] = await listTrash(env.DB);
    const outcome = await restoreFromTrash(env.DB, trashed!.id, memberKeys(await listMembersWithKeys(env.DB)));
    if ('refused' in outcome) throw new Error(outcome.refused);
    expect(strip(await seatsOf(outcome.id))).toEqual(before);
  }, 20_000); // 3,900 seats: about 2 s alone, past the default 5 s on a busy machine

  it('deletes a game at the app’s own caps: every play in the snapshot, the newest plays’ players while they fit', async () => {
    const { asha, game } = await household();
    // The most the app lets a game hold: 5,000 plays, 20 players each, every name 40 characters of four bytes — some
    // 19 MB of seats, where D1 takes 2 MB a value. Its snapshot was one value: the delete failed, whole (SQLITE_TOOBIG).
    await env.DB.prepare(
      `WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM n WHERE k < ${MAX_PLAYS_PER_ITEM})
       INSERT INTO plays (item_id, played_on, logged_by) SELECT ?1, date(?2, '-' || (${MAX_PLAYS_PER_ITEM} - k) || ' days'), ?3 FROM n`,
    )
      .bind(game.id, daysAgo(0), asha.id)
      .run();
    await env.DB.prepare(
      `WITH RECURSIVE s(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM s WHERE k < ${MAX_PLAYERS_PER_PLAY})
       INSERT INTO play_players (play_id, user_id, name, won)
       SELECT p.id, NULL, substr(replace(hex(zeroblob(20)), '0', '😀'), 1, ${MAX_GUEST_NAME - 2}) || printf('%02d', s.k), s.k = 1
       FROM plays p, s WHERE p.item_id = ?1 ORDER BY p.id, s.k`,
    )
      .bind(game.id)
      .run();
    expect(await rows('SELECT count(*) AS n FROM play_players')).toEqual([{ n: MAX_PLAYS_PER_ITEM * MAX_PLAYERS_PER_PLAY }]);

    expect(await trashItems(env.DB, [game.id], { id: asha.id, sessionKey: asha.sessionKey })).toMatchObject({ trashed: 1 });
    const [trashed] = await listTrash(env.DB);
    const raw = (await getTrash(env.DB, trashed!.id))!.payload;
    const bytes = (text: string) => new TextEncoder().encode(text).length;
    expect(bytes(raw)).toBeLessThan(2_000_000);
    const payload = JSON.parse(raw) as TrashPayload;
    expect(payload.plays).toHaveLength(MAX_PLAYS_PER_ITEM); // every play, oldest first
    const seated = payload.plays.filter((p) => p.players!.length);
    const perPlay = bytes(JSON.stringify(seated[0]!.players));
    expect(seated.every((p) => p.players!.length === MAX_PLAYERS_PER_PLAY)).toBe(true); // a play's players whole, or none
    expect(seated).toHaveLength(Math.floor(TRASH_SEATS_BYTES / perPlay)); // as many as fit the bound
    expect(seated.length).toBeGreaterThan(200);
    expect(payload.plays.slice(-seated.length)).toEqual(seated); // and they are the newest plays'
    expect(payload.plays.at(-1)!.playedOn).toBe(daysAgo(0));

    // the restore is what the snapshot says: every play back, the newest with their tables
    const outcome = await restoreFromTrash(env.DB, trashed!.id, memberKeys(await listMembersWithKeys(env.DB)));
    if ('refused' in outcome) throw new Error(outcome.refused);
    expect(await rows('SELECT count(*) AS n FROM plays WHERE item_id = ?1', outcome.id)).toEqual([{ n: MAX_PLAYS_PER_ITEM }]);
    expect(
      await rows(
        `SELECT count(DISTINCT pp.play_id) AS plays, count(*) AS seats, min(p.played_on) AS oldest, sum(pp.won) AS wins
         FROM play_players pp JOIN plays p ON p.id = pp.play_id WHERE p.item_id = ?1`,
        outcome.id,
      ),
    ).toEqual([{ plays: seated.length, seats: seated.length * MAX_PLAYERS_PER_PLAY, oldest: daysAgo(seated.length - 1), wins: seated.length }]);
  }, 120_000);

  it('keeps every player of a much-played game of an ordinary household: 5,000 plays of five', async () => {
    const { asha, ravi, mira, game } = await household();
    await env.DB.prepare(
      `WITH RECURSIVE n(k) AS (SELECT 1 UNION ALL SELECT k + 1 FROM n WHERE k < ${MAX_PLAYS_PER_ITEM})
       INSERT INTO plays (item_id, played_on, logged_by) SELECT ?1, date(?2, '-' || k || ' days'), ?3 FROM n`,
    )
      .bind(game.id, daysAgo(0), asha.id)
      .run();
    await env.DB.prepare(
      `INSERT INTO play_players (play_id, user_id, name, won)
       SELECT p.id, s.u, s.n, 0 FROM plays p
       JOIN (SELECT 0 AS k, ?2 AS u, NULL AS n UNION ALL SELECT 1, ?3, NULL UNION ALL SELECT 2, ?4, NULL UNION ALL SELECT 3, NULL, 'Meera' UNION ALL SELECT 4, NULL, 'Arun') s
       WHERE p.item_id = ?1 ORDER BY p.id, s.k`,
    )
      .bind(game.id, asha.id, ravi.id, mira.id)
      .run();
    await trashItems(env.DB, [game.id], { id: asha.id, sessionKey: asha.sessionKey });
    const [trashed] = await listTrash(env.DB);
    const payload = JSON.parse((await getTrash(env.DB, trashed!.id))!.payload) as TrashPayload;
    expect(payload.plays.filter((p) => p.players!.length === 5)).toHaveLength(MAX_PLAYS_PER_ITEM);
  }, 120_000);

  it('restores a snapshot from before players as it always did', async () => {
    const { asha, game } = await household();
    await logPlay(env.DB, game.id, daysAgo(12), asha.id);
    await trashItems(env.DB, [game.id], { id: asha.id, sessionKey: asha.sessionKey });
    const [trashed] = await listTrash(env.DB);
    // as 1.12.0 wrote it: plays without a `players` key
    await env.DB.prepare("UPDATE trash SET payload = json_set(payload, '$.plays', json(?2)) WHERE id = ?1")
      .bind(trashed!.id, JSON.stringify([{ playedOn: daysAgo(12), loggedBy: asha.id }]))
      .run();
    const outcome = await restoreFromTrash(env.DB, trashed!.id, memberKeys(await listMembersWithKeys(env.DB)));
    if ('refused' in outcome) throw new Error(outcome.refused);
    expect(await playIds(outcome.id)).toHaveLength(1);
    expect(await rows('SELECT * FROM play_players')).toEqual([]);
  });
});

// ---------- private ----------

describe('players and winners stay in the app', () => {
  it('a share page says how many times, and nothing of who; a connection gets nothing at all', async () => {
    const { asha, ravi, game } = await household();
    await env.DB.prepare("UPDATE users SET display_name = 'Asha Displayname' WHERE id = ?1").bind(asha.id).run();
    await env.DB.prepare('UPDATE site_settings SET names_on_shares = 1, names_to_connections = 1').run();
    await logPlay(env.DB, game.id, daysAgo(3), asha.id, [m(asha, true), m(ravi), guest('Guestname Sentinel', true)]);
    const item = (await rows<Item>('SELECT * FROM items WHERE id = ?1', game.id))[0]!;
    const asItem = { ...game, ...item } as Item;
    for (const out of [toPublicItem(asItem, { plays: 1 }), toGiftItem(asItem, []), toConnectionItem(asItem)]) {
      for (const forbidden of ['players', 'winners', 'won', 'tally', 'guests']) expect(out).not.toHaveProperty(forbidden);
    }

    const token = newShareToken();
    await createShare(env.DB, { token, libraryId: game.libraryId, name: 'Our games' });
    const bodies = [
      await (await as(null, `/share/${token}`)).text(),
      await (await as(null, `/share/${token}/items/${game.id}`)).text(),
      await (await as(null, `/share/${token}/feed.atom`)).text(),
      await (await as(null, `/share/${token}/feed.rss`)).text(),
    ];
    expect(bodies[1]).toContain('<dt>Played</dt><dd class="mono">once</dd>');
    for (const body of bodies) {
      for (const secret of ['Guestname Sentinel', 'Asha Displayname', 'asha', 'ravi', 'play-players', 'play-tally', '/players', 'won']) expect(body).not.toContain(secret);
    }

    const keys = await makeKeys();
    const a = instanceA({ ...env, FEDERATION_PRIVATE_KEY: keys.secret } as Bindings);
    await setUpA();
    const peer = await makePeer('Riverbank library');
    await connectPeer(peer);
    const view = await createConnectionView(env.DB, { name: 'All', libraryId: null, mediaType: null, status: null, owned: null });
    await setPlayPlayers(env.DB, game.id, (await playIds(game.id))[0]!, [m(ravi, true), guest('Guestname Sentinel')]); // a change after the view exists
    for (const path of [`/federation/shelf?view=${view.id}`, `/federation/item?view=${view.id}&id=${game.id}`, `/federation/feed?view=${view.id}&since=0`, '/federation/outbox?since=0']) {
      const res = await a.signedGet(path, peer);
      expect(res.status, path).toBe(200);
      const body = await res.text();
      for (const secret of ['Guestname Sentinel', 'Asha Displayname', '"players"', '"won"', 'playCount']) expect(body, path).not.toContain(secret);
    }
    // and no trigger watches the table: nothing was queued for anyone by any of it
    expect(await rows("SELECT name FROM sqlite_master WHERE type = 'trigger' AND (tbl_name = 'play_players' OR sql LIKE '%play_players%')")).toEqual([]);
  });
});
