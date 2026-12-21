// "Do your connections have it?" (ARCH.md §16 #129): what a connected household may learn by asking for a title, and
// what this household shows of the answers.
import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConnectionView, findKey } from '../src/db/federation';
import { createItem, createLibrary, createLoan } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { answerOutbound, connectPeer, instanceA, json, makeKeys, makePeer, sessionCookie, setUpA, signedBy, type Peer } from './federation-helpers';

let a: ReturnType<typeof instanceA>;
let peer: Peer;
let connectionId: number;
let shelf: { id: number };
let ours: Awaited<ReturnType<typeof makeKeys>>;

beforeEach(async () => {
  ours = await makeKeys();
  a = instanceA({ ...env, FEDERATION_PRIVATE_KEY: ours.secret } as Bindings);
  await setUpA();
  peer = await makePeer('Riverbank library');
  connectionId = (await connectPeer(peer)).id;
  shelf = await createLibrary(env.DB, 'Books');
});
afterEach(() => vi.unstubAllGlobals());

const view = (over: Partial<Parameters<typeof createConnectionView>[1]> = {}) =>
  createConnectionView(env.DB, { name: 'All', libraryId: null, mediaType: null, status: null, owned: null, ...over });
const ask = async (title: string, type = 'book') => {
  const res = await a.signedGet(`/federation/find?${new URLSearchParams({ type, title })}`, peer);
  return { status: res.status, matches: res.status === 200 ? ((await res.json()) as { matches: Array<{ view: number; item: { title: string; available: boolean } }> }).matches : [] };
};
const titles = async (title: string) => (await ask(title)).matches.map((m) => m.item.title);

describe('being asked', () => {
  it('finds a title whatever its case or subtitle, on either side, and nothing that merely contains it', async () => {
    const v = await view();
    for (const title of ['Dune', 'Dune: Deluxe Edition', 'DUNE (Dune, #1)', 'Dune Messiah', 'The Road to Dune']) {
      await createItem(env.DB, { libraryId: shelf.id, title, mediaType: 'book', copies: 1 });
    }
    expect(await titles('dune: a novel')).toEqual(['Dune', 'Dune: Deluxe Edition', 'DUNE (Dune, #1)']);
    expect((await ask('Dune')).matches[0]!.view).toBe(v!.id);
    expect(await titles('Du%')).toEqual([]); // no pattern gets through
    expect(findKey(': odd')).toBe(': odd'); // a title that is all subtitle is itself
  });

  it('says nothing of what notes, a location or a tag hold', async () => {
    await view();
    await createItem(env.DB, { libraryId: shelf.id, title: 'Plain', mediaType: 'book', copies: 1, notes: 'secretnote', location: 'secretplace' });
    expect((await ask('Plain')).matches).toHaveLength(1);
    for (const word of ['secretnote', 'secretplace', 'notes:secretnote']) expect((await ask(word)).matches, word).toEqual([]);
  });

  it('answers only for owned items inside a shared view, each once, and says whether a copy is free', async () => {
    const other = await createLibrary(env.DB, 'Private');
    await createItem(env.DB, { libraryId: other.id, title: 'Hidden', mediaType: 'book', copies: 1 });
    await createItem(env.DB, { libraryId: shelf.id, title: 'Wanted', mediaType: 'book', copies: 0 });
    const lent = await createItem(env.DB, { libraryId: shelf.id, title: 'Lent', mediaType: 'book', copies: 1 });
    expect((await ask('Lent')).matches).toEqual([]); // nothing is shared yet
    await view({ libraryId: shelf.id });
    await view({ libraryId: shelf.id, name: 'Again' });
    expect(await titles('Hidden')).toEqual([]);
    expect(await titles('Wanted')).toEqual([]);
    expect((await ask('Lent')).matches.map((m) => m.item.available)).toEqual([true]);
    await createLoan(env.DB, { itemId: lent.id, borrower: 'Someone Private' });
    const res = await a.signedGet('/federation/find?type=book&title=Lent', peer);
    const body = await res.text();
    expect(body).toContain('"available":false');
    expect(body).not.toContain('Someone Private');
  });

  it('refuses a stranger, and a request with no title or an unknown type', async () => {
    expect((await a.signedGet('/federation/find?type=book&title=x', await makePeer('Stranger'))).status).toBe(401);
    expect((await ask('')).status).toBe(400);
    expect((await ask('x', 'boat')).status).toBe(400);
    expect((await ask('x'.repeat(301))).status).toBe(400);
  });
});

describe('asking', () => {
  const found = {
    view: 7,
    item: { id: 70, mediaType: 'book', title: '<i>Dune</i>', creators: 'Frank Herbert', published: null, coverKey: null, rating: null, inCollection: true, available: true, stamp: '0123456789abcdef' },
  };

  it('is offered on a book not owned, and sends the title only once pressed, signed', async () => {
    const wanted = await createItem(env.DB, { libraryId: shelf.id, title: 'Dune & more', mediaType: 'book', copies: 0 });
    const owned = await createItem(env.DB, { libraryId: shelf.id, title: 'Emma', mediaType: 'book', copies: 1 });
    const member = await sessionCookie('member');
    const sent = answerOutbound(() => json({ matches: [found] }));
    const html = await (await a.get(`/items/${wanted.id}`, member)).text();
    expect(html).toContain('hx-get="/households/find?type=book&amp;title=Dune+%26+more"');
    expect(await (await a.get(`/items/${owned.id}`, member)).text()).not.toContain('/households/find');
    expect(sent.filter((r) => r.url.includes('/federation/find'))).toEqual([]);

    const answer = await (await a.get('/households/find?type=book&title=Dune+%26+more', member)).text();
    const [asked] = sent.filter((r) => r.url.includes('/federation/find'));
    expect(new URL(asked!.url).searchParams.get('title')).toBe('Dune & more');
    expect(await signedBy(ours.pair.publicKey, asked!)).toBe(true);
    expect(answer).toContain(`<a href="/households/${connectionId}/views/7/items/70">&lt;i&gt;Dune&lt;/i&gt;</a>`);
    expect(answer).toContain('Available');
  });

  it('is offered on an Add result not in the catalog, and on none while no household is connected', async () => {
    const member = await sessionCookie('member');
    const sent = answerOutbound((req) =>
      req.url.includes('boardgamegeek.com/xmlapi2/search')
        ? new Response('<items><item type="boardgame" id="1"><name type="primary" value="Azul"/></item><item type="boardgame" id="2"><name type="primary" value="Azul Duel"/></item></items>')
        : req.url.includes('boardgamegeek.com/xmlapi2/thing')
          ? new Response('<items><item type="boardgame" id="1"><name type="primary" value="Azul"/></item><item type="boardgame" id="2"><name type="primary" value="Azul Duel"/></item></items>')
          : json({}, 404),
    );
    a = instanceA({ ...env, BGG_TOKEN: 't', FEDERATION_PRIVATE_KEY: ours.secret } as Bindings);
    await createItem(env.DB, { libraryId: shelf.id, title: 'Azul', mediaType: 'boardgame', copies: 1, details: JSON.stringify({ bgg_id: 1 }) });
    const results = async () => (await a.get('/add/results?type=boardgame&q=azul', member)).text();
    const html = await results();
    expect(html).toContain('hx-get="/households/find?type=boardgame&amp;title=Azul+Duel"');
    expect(html).not.toContain('title=Azul"'); // already here
    expect(sent.some((r) => r.url.startsWith(peer.url))).toBe(false);
    await env.DB.prepare("DELETE FROM connections").run();
    expect(await results()).not.toContain('/households/find');
  });

  it('tells apart nothing found, an older version, and no answer', async () => {
    const old = await makePeer('Old mill');
    const gone = await makePeer('Gone fishing');
    await connectPeer(old);
    await connectPeer(gone);
    answerOutbound((req) => (req.url.startsWith(old.url) ? json({}, 404) : req.url.startsWith(gone.url) ? json({ nonsense: 1 }, 500) : json({ matches: [] })));
    const answer = await (await a.get('/households/find?type=book&title=Nowhere', await sessionCookie('member'))).text();
    expect(answer).toContain('Not on a shelf shared by Riverbank library.');
    expect(answer).toContain('Can’t be asked until they update Nalanda: Old mill.');
    expect(answer).toContain('Didn’t answer just now: Gone fishing.');
  });

  it('needs a signed-in member, and connections switched on', async () => {
    const sent = answerOutbound(() => json({ matches: [found] }));
    expect((await a.get('/households/find?type=book&title=x')).status).toBe(302);
    expect((await instanceA(env).get('/households/find?type=book&title=x', await sessionCookie('member'))).status).toBe(404);
    expect(sent).toEqual([]);
  });
});
