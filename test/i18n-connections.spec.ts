// The Feed, Connections and Shared links in a household's language (ARCH.md §16 #93): a feed entry is one sentence in
// the language's own word order, with the other household's words in it still escaped text, and what is stored stays
// English while the page translates it.
import { env } from 'cloudflare:test';
import { expect, it } from 'vitest';
import { createSubscription, storeEntries } from '../src/db/federation';
import { createLibrary, createShare, updateSiteSettings } from '../src/db/queries';
import type { Bindings } from '../src/env';
import feedSource from '../src/federation/feed.ts?raw';
import { en } from '../src/i18n/strings';
import { hi } from '../src/i18n/hi';
import { ta } from '../src/i18n/ta';
import { newShareToken } from '../src/lib/share';
import { answerOutbound, connectPeer, instanceA, json, makeKeys, makePeer, sessionCookie, setUpA, sqlAgo } from './federation-helpers';

const STAMP = '0123456789abcdef';

async function followed() {
  const a = instanceA({ ...env, FEDERATION_PRIVATE_KEY: (await makeKeys()).secret } as Bindings);
  await setUpA();
  const connection = await connectPeer(await makePeer('Riverbank <i>'));
  const sub = (await createSubscription(env.DB, { connectionId: connection.id, viewId: 1, viewName: 'All', intervalMinutes: 1440, retentionDays: 30, maxEntries: 100 }))!;
  return { a, connection, sub, cookie: await sessionCookie('admin') };
}

it('says what happened as one sentence, in the language’s own order, and escapes the names in it', async () => {
  const { a, sub, cookie } = await followed();
  const item = {
    id: 5, mediaType: 'book', title: 'Emma <b>', creators: null, published: null, coverKey: null, rating: 8, review: null, reviewTruncated: false,
    inCollection: true, completedOn: null, stamp: STAMP, progress: null, readCount: 1, by: 'Priya <u>',
  };
  await storeEntries(
    env.DB,
    sub.id,
    ['finished', 'rated'].map((kind, i) => ({ remoteId: i + 1, itemRemoteId: 5, itemStamp: STAMP, kind, publishedAt: sqlAgo(5), item: JSON.stringify(item), bytes: 100 })) as Parameters<typeof storeEntries>[2],
  );
  const line = async (language: string) => {
    await updateSiteSettings(env.DB, { language });
    return (await (await a.get('/feed', cookie)).text()).match(/<p class="feed-line">[\s\S]*?<\/p>/)![0];
  };
  const by = '<span class="feed-by">Priya &lt;u&gt; </span>';
  const title = '<strong>Emma &lt;b&gt;</strong>';
  expect(await line('en')).toBe(`<p class="feed-line">${by}<span class="muted">finished and rated</span> ${title}</p>`);
  expect(await line('hi')).toBe(`<p class="feed-line">${by}<span class="muted">ने</span> ${title} <span class="muted">को पूरा किया और रेटिंग दी</span></p>`);
  expect(await line('ta')).toBe(`<p class="feed-line">${by}${title} <span class="muted">என்பதை முடித்து, மதிப்பிட்டார்</span></p>`);
});

it('shows a stored pull error in the page’s language: every one the pull can store has its key', async () => {
  const stored = [...feedSource.matchAll(/recordPull\(db, sub, \{ error: '([^']+)' \}\)/g)].map((m) => m[1]!);
  expect(stored.length).toBeGreaterThanOrEqual(4);
  expect(Object.values(en)).toEqual(expect.arrayContaining(stored));

  const { a, connection, sub, cookie } = await followed();
  answerOutbound(() => json({ views: [] }));
  await env.DB.prepare('UPDATE feed_subscriptions SET last_error = ?1 WHERE id = ?2').bind(en['connections.pull_failed'], sub.id).run();
  await updateSiteSettings(env.DB, { language: 'hi' });
  const page = await (await a.get(`/connections/${connection.id}/feed`, cookie)).text();
  expect(page).toContain(hi.strings['connections.pull_failed']);
  expect(page).not.toContain(en['connections.pull_failed']);
});

it('Connections and Shared links follow the language too', async () => {
  const { a, cookie } = await followed();
  const shelf = await createLibrary(env.DB, 'Novels');
  await createShare(env.DB, { token: newShareToken(), name: 'Friends', libraryId: shelf.id, sort: 'title' });
  await updateSiteSettings(env.DB, { language: 'ta' });
  const connections = await (await a.get('/connections', cookie)).text();
  for (const key of ['connections.this_library', 'connections.goals_note', 'connections.share_view'] as const) expect(connections, key).toContain(ta.strings[key]);
  const shares = await (await a.get('/shares', cookie)).text();
  for (const key of ['shares.note', 'shares.goals_label', 'shares.download_png'] as const) expect(shares, key).toContain(ta.strings[key]);
});
