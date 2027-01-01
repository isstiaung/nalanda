// Recommendations between connected households (ARCH.md §16 #58): "Recommend to…" on an item's page, which sends one
// of this household's items to one connected household with an optional note, and the Recommended page, which lists
// what connected households recommended here — to add to a want list, or dismiss.
//
// Any member may recommend, signed with outwardName() — a display name while names go to connections, else "A member",
// never the username. Only an item inside a connection view can be recommended, so a recommendation never shows a
// connection anything its views don't. Everything a recommendation from them carries is a string from another
// instance and renders only as escaped text; its cover loads only from their own /covers/<uuid>.
import { Hono, type Context } from 'hono';
import type { Child, FC } from 'hono/jsx';
import {
  claimRecommendation,
  dismissRecommendation,
  getConnection,
  getFederationSettings,
  getRecommendation,
  linkWantedItem,
  openRecommendations,
  recommendableItem,
  recommendTargetsOf,
  recommendTargetsStatement,
  recommendToConnection,
  sentRecommendations,
  recommendedToday,
  sentToday,
  wantedBefore,
  wantRecommendedAs,
  type RecommendTarget,
} from '../db/federation';
import {
  createItemWithTags,
  existingForWant,
  getItem,
  getLibrary,
  listLibraries,
  outwardName,
  outwardNameOf,
  outwardNameStatement,
} from '../db/queries';
import type { FederationSettings, Item, RecommendationStatus } from '../db/schema';
import type { AppEnv } from '../env';
import { MAX_RECOMMEND_NOTE_CHARS, MAX_RECOMMENDATIONS_PER_DAY, MAX_SENT_PER_DAY, RECOMMENDATIONS_SHOWN } from '../federation/config';
import { fetchDescriptor, peerAccepts } from '../federation/http';
import { coverUrl, itemStamp, toRecommendedItem } from '../federation/items';
import { loadIdentity, type Identity } from '../federation/keys';
import { recommend, RECOMMEND_ID_KEYS, recommendId, type RecommendIds } from '../federation/messages';
import { federationOffline } from '../federation/offline';
import { pushNow } from '../federation/outbox';
import { isRecord } from '../lib/condition';
import { deleteCover, isLocalInstance, storeCover } from '../lib/covers';
import { recordCover } from '../metadata';
import type { StringKey } from '../i18n';
import { AskConnections } from '../views/components';
import { Fill, mediaLabel, useI18n } from '../views/i18n';
import { cspAllowImages } from '../lib/csp';
import { page, PullNews } from '../views/layout';
import { TheirCover } from './borrowing';
import { ledgerDate } from '../lib/dates';
import { fitItemText } from '../lib/limits';

const recommendations = new Hono<AppEnv>();

type Enabled = { identity: Identity; settings: FederationSettings };

async function enabled(c: Context<AppEnv>): Promise<Enabled | null> {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  if (!identity) return null;
  const settings = await getFederationSettings(c.env.DB);
  return settings ? { identity, settings } : null;
}

const digits = (raw: unknown) => (typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null);
const noteText = (raw: unknown) => (typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').trim() : '');

// ---------- sending, from an item's page ----------

/**
 * What became of a send, by the code its redirect carries: the sentence, whether it's an error, and which field it's
 * about. Only these codes are ever shown, and the household's name comes from this instance's own list.
 */
const OUTCOMES: Record<string, { error: boolean; field: 'to' | 'note'; text: StringKey }> = {
  sent: { error: false, field: 'to', text: 'recommend.outcome_sent' },
  queued: { error: false, field: 'to', text: 'recommend.outcome_queued' },
  old: { error: true, field: 'to', text: 'recommend.outcome_old' },
  unreachable: { error: true, field: 'to', text: 'recommend.outcome_unreachable' },
  refused: { error: true, field: 'to', text: 'recommend.outcome_refused' },
  duplicate: { error: true, field: 'to', text: 'recommend.outcome_duplicate' },
  limit: { error: true, field: 'to', text: 'household.day_limit' },
  household: { error: true, field: 'to', text: 'recommend.outcome_household' },
  note: { error: true, field: 'note', text: 'recommend.outcome_note' },
  unshared: { error: true, field: 'to', text: 'recommend.outcome_unshared' },
};

const SENT_STATE: Partial<Record<RecommendationStatus, StringKey>> = { open: 'recommend.state_recommended', refused: 'recommend.state_refused' };

/**
 * "Recommend to…" for an item's page, in two steps so it costs the page no D1 call: `statements` — none unless
 * connections are on; else the households and the name it would be signed with — go into the page's own batch
 * (itemPageLog), and `render` builds the section from their results. The section is null without a household to send
 * to, so the page is otherwise unchanged.
 */
export async function recommendOnItemPage(
  c: Context<AppEnv>,
  item: Item,
): Promise<{ statements: D1PreparedStatement[]; render: (results: D1Result[]) => Child | null }> {
  if (!(await loadIdentity(c.env.FEDERATION_PRIVATE_KEY))) return { statements: [], render: () => null };
  return {
    statements: [recommendTargetsStatement(c.env.DB, item.id), outwardNameStatement(c.env.DB, c.get('user').id)],
    render: ([targets, name]) => recommendSection(c, item, recommendTargetsOf(targets), outwardNameOf(name?.results[0])),
  };
}

function recommendSection(
  c: Context<AppEnv>,
  item: Item,
  { shared, households }: { shared: boolean; households: RecommendTarget[] },
  signedAs: string,
): Child | null {
  if (!households.length) return null;
  const i18n = c.get('i18n');
  const { t } = i18n;
  const ask = item.copies === 0 ? <AskConnections title={item.title} mediaType={item.mediaType} /> : null;
  const code = c.req.query('recommend');
  const outcome = code && Object.hasOwn(OUTCOMES, code) ? OUTCOMES[code]! : null;
  const to = digits(c.req.query('to'));
  const named = households.find((h) => h.id === to)?.householdName ?? t(code === 'old' || code === 'refused' ? 'recommend.they' : 'recommend.them');
  const open = households.filter((h) => h.lastStatus !== 'open');
  const errorFor = (field: 'to' | 'note') => (outcome?.error && outcome.field === field ? 'recommend-status' : undefined);

  return (
    <>
      {ask}
      <details class="recommend" id="recommend" open={outcome ? true : undefined}>
        <summary>{t('recommend.to_summary')}</summary>
        {outcome ? (
          <p id="recommend-status" class={outcome.error ? 'error' : 'notice'} role={outcome.error ? 'alert' : 'status'}>
            {t(outcome.text, { household: named, max: MAX_RECOMMEND_NOTE_CHARS })}
          </p>
        ) : null}
        {!shared ? (
          <p class="muted">{t('recommend.unshared')}</p>
        ) : open.length ? (
          <form method="post" action={`/items/${item.id}/recommend`} class="recommend-form">
            <label for="recommend-to">{t('recommend.household')}</label>
            <select id="recommend-to" name="connectionId" required aria-invalid={errorFor('to') ? 'true' : undefined} aria-describedby={errorFor('to')}>
              {open.map((h) => (
                <option value={String(h.id)} selected={h.id === to}>
                  {h.householdName}
                </option>
              ))}
            </select>
            <label for="recommend-note">
              {t('household.note')} <span class="muted">{t('recommend.optional')}</span>
            </label>
            <textarea
              id="recommend-note"
              name="note"
              rows={2}
              maxlength={MAX_RECOMMEND_NOTE_CHARS}
              aria-invalid={errorFor('note') ? 'true' : undefined}
              aria-describedby={['recommend-hint', errorFor('note')].filter(Boolean).join(' ')}
            ></textarea>
            <p id="recommend-hint" class="muted">
              {t('recommend.hint', { type: mediaLabel(i18n, item.mediaType).toLowerCase(), name: signedAs })}
            </p>
            <button type="submit">{t('recommend.send')}</button>
          </form>
        ) : (
          <p class="muted">{t('recommend.all_told')}</p>
        )}
        <SentTo households={households} />
      </details>
    </>
  );
}

/** The households this item has already gone to, and whether any turned it away. */
const SentTo: FC<{ households: RecommendTarget[] }> = ({ households }) => {
  const { t } = useI18n();
  const sent = households.filter((h) => h.lastStatus && SENT_STATE[h.lastStatus]);
  return sent.length ? (
    <ul class="recommend-sent">
      {sent.map((h) => (
        <li>
          {h.householdName}
          <span class="muted"> · {t(SENT_STATE[h.lastStatus!]!)} </span>
          <span class="mono">{h.lastAt ? ledgerDate(h.lastAt) : null}</span>
        </li>
      ))}
    </ul>
  ) : null;
};

/**
 * Send one: checked against their descriptor first — a household that doesn't list `Recommend` in `accepts` is on 1.4.0
 * or older, which refuses a type it doesn't know, so nothing is queued for it — then stored and queued in one batch and
 * pushed at once, so the member learns what happened. A push that doesn't land waits in the outbox for their pull.
 */
recommendations.post('/items/:id/recommend', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const item = await getItem(c.env.DB, Number(c.req.param('id')));
  if (!item) return c.notFound();
  const back = (code: keyof typeof OUTCOMES, to?: number) =>
    c.redirect(`/items/${item.id}?recommend=${code}${to ? `&to=${to}` : ''}#recommend`);

  const form = await c.req.parseBody();
  const connectionId = digits(form['connectionId']);
  const note = noteText(form['note']);
  const connection = connectionId ? await getConnection(c.env.DB, connectionId) : null;
  if (!connection || connection.status !== 'active') return back('household');
  if (note.length > MAX_RECOMMEND_NOTE_CHARS) return back('note', connection.id);
  const found = await recommendableItem(c.env.DB, item.id);
  if (!found) return back('unshared', connection.id);
  // this household's own daily limits to them: every message, and recommendations however they fared — a refused one
  // leaves the outbox, so the first alone would let a member try again and again against a household that refuses
  if ((await sentToday(c.env.DB, connection.id)) >= MAX_SENT_PER_DAY) return back('limit', connection.id);
  if ((await recommendedToday(c.env.DB, connection.id)) >= MAX_RECOMMENDATIONS_PER_DAY) return back('limit', connection.id);

  // a restored copy contacts nobody (§16 #92): to its pages every household is out of reach, and nothing is queued
  if (federationOffline(c.env)) return back('unreachable', connection.id);
  const descriptor = await fetchDescriptor(connection.baseUrl);
  if (!descriptor) return back('unreachable', connection.id);
  if (!peerAccepts(descriptor, 'Recommend')) return back('old', connection.id);

  const user = c.get('user');
  const message = recommend(
    ctx.settings.baseUrl,
    toRecommendedItem(found.item, await itemStamp(found.item), found.viewId),
    // a display name while names go to connections, else "A member" — never the username (§16 #45)
    await outwardName(c.env.DB, user.id),
    note || null,
  );
  const id = await recommendToConnection(
    c.env.DB,
    {
      activityId: message.id,
      connectionId: connection.id,
      ourItemId: item.id,
      senderId: user.id,
      mediaType: message.item.mediaType,
      title: message.item.title,
      creators: message.item.creators,
      published: message.item.published,
      coverKey: message.item.coverKey,
      identifiers: JSON.stringify(message.item.ids),
      recommender: message.recommender,
      note: message.note,
    },
    message,
  );
  if (id === null) return back('duplicate', connection.id);
  // A refusal takes it out of the outbox and marks it refused, together (dropRefused); nothing is retried after it.
  const outcome = await pushNow(c, ctx.identity, ctx.settings, connection, message);
  if (outcome === 'delivered') return back('sent', connection.id);
  if (outcome === 'refused') return back('refused', connection.id);
  return back('queued', connection.id);
});

// ---------- the Recommended page ----------

const DONE: Record<string, { error: boolean; text: StringKey }> = {
  dismissed: { error: false, text: 'recommend.done_dismissed' },
  wanted: { error: false, text: 'recommend.done_wanted' },
  shelf: { error: true, text: 'recommend.done_shelf' },
  gone: { error: true, text: 'recommend.done_gone' },
};

const SENT_PILL: Record<RecommendationStatus, [string, StringKey]> = {
  open: ['pill done', 'recommend.status_sent'],
  refused: ['pill dropped', 'recommend.status_refused'],
  dismissed: ['pill ghost', 'recommend.status_sent'], // never on a sent one: their answer stays with them
  wanted: ['pill ghost', 'recommend.status_sent'],
};

recommendations.get('/recommendations', async (c) => {
  const ctx = await enabled(c);
  const i18n = c.get('i18n');
  const { t } = i18n;
  if (!ctx) {
    // With a key but the library not yet named on Connections, the menu already offers this page (§16 #137): it says
    // what is missing, as the Feed does, rather than answer "Not found" to its own link. Without a key it isn't there.
    if (!(await loadIdentity(c.env.FEDERATION_PRIVATE_KEY))) return c.notFound();
    return page(
      c,
      t('recommend.title'),
      <>
        <div class="page-head">
          <div>
            <h1>{t('recommend.title')}</h1>
          </div>
        </div>
        <p class="muted">
          {t('feed.not_set_up')}
          {c.get('user').role === 'admin' ? (
            <>
              {' '}
              <Fill text={t('feed.not_set_up_admin')} with={{ connections: <a href="/connections">{t('nav.connections')}</a> }} />
            </>
          ) : null}
        </p>
      </>,
    );
  }
  const [received, sent, shelves] = await Promise.all([
    openRecommendations(c.env.DB, RECOMMENDATIONS_SHOWN),
    sentRecommendations(c.env.DB, RECOMMENDATIONS_SHOWN),
    listLibraries(c.env.DB),
  ]);
  // opening the list no longer pulls connections' outboxes itself — a GET writes nothing (§16 #120): the page asks for
  // the pull once it is shown (PullNews below) — where a recommendation that missed its push waits
  const code = c.req.query('done');
  const done = code && Object.hasOwn(DONE, code) ? DONE[code]! : null;
  const added = code === 'wanted' ? digits(c.req.query('item')) : null;
  // a recommended item's cover is on the household's instance that sent it: this page's policy names those (§16 #118)
  cspAllowImages(c, received.map((r) => r.baseUrl));

  return page(
    c,
    t('recommend.title'),
    <>
      {federationOffline(c.env) ? null : <PullNews back="/recommendations" />}
      <div class="page-head">
        <div>
          <h1>{t('recommend.title')}</h1>
          <span class="sub">{t('recommend.sub', { count: received.length })}</span>
        </div>
      </div>
      {done ? (
        <p class={done.error ? 'error' : 'notice'} role={done.error ? 'alert' : 'status'}>
          {t(done.text)}
          {added ? (
            <>
              {' '}
              <a href={`/items/${added}`}>{t('trash.open_it')}</a>
            </>
          ) : null}
        </p>
      ) : null}

      {received.length ? (
        <ol class="feed recommend-list">
          {received.map((r) => (
            <li class="feed-card" id={`recommendation-${r.id}`}>
              <div class="feed-cover">
                <TheirCover baseUrl={r.baseUrl} coverKey={r.coverKey} title={r.title} mediaType={r.mediaType} />
              </div>
              <div class="feed-body">
                <p class="eyebrow">{mediaLabel(i18n, r.mediaType)}</p>
                <p class="feed-line">
                  <strong>
                    <bdi>{r.title}</bdi>
                  </strong>
                  {r.creators ? (
                    <>
                      <br />
                      <small>
                        <bdi>{r.creators}</bdi>
                      </small>
                    </>
                  ) : null}
                </p>
                <p class="recommend-from">
                  <Fill
                    text={t('recommend.from')}
                    with={{
                      person: <bdi class="reviewer">{r.recommender}</bdi>,
                      household: <bdi>{r.householdName}</bdi>,
                      date: <span class="mono">{ledgerDate(r.createdAt)}</span>,
                    }}
                  />
                </p>
                {r.note ? <p class="feed-review prewrap recommend-note">{r.note}</p> : null}
                <div class="recommend-actions">
                  {shelves.length ? (
                    <form method="post" action={`/recommendations/${r.id}/want`} class="inline-form">
                      {shelves.length > 1 ? (
                        <>
                          <label for={`want-shelf-${r.id}`} class="muted">
                            {t('item.shelf')}<span class="sr-only">{t('recommend.shelf_for', { title: r.title })}</span>
                          </label>
                          <select id={`want-shelf-${r.id}`} name="libraryId">
                            {shelves.map((l) => (
                              <option value={String(l.id)}>{l.name}</option>
                            ))}
                          </select>
                        </>
                      ) : (
                        <input type="hidden" name="libraryId" value={String(shelves[0]!.id)} />
                      )}
                      <button type="submit">
                        {t('recommend.want')}<span class="sr-only">: {r.title}</span>
                      </button>
                    </form>
                  ) : null}
                  <form method="post" action={`/recommendations/${r.id}/dismiss`} class="inline">
                    <button type="submit" class="btn">
                      {t('recommend.dismiss')}<span class="sr-only">: {r.title}</span>
                    </button>
                  </form>
                  {r.theirItemId && r.theirViewId ? (
                    <a href={`/households/${r.connectionId}/views/${r.theirViewId}/items/${r.theirItemId}`}>
                      {t('recommend.on_their_shelf')}<span class="sr-only">: {r.title}</span>
                    </a>
                  ) : null}
                </div>
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p class="muted">{t('recommend.empty')}</p>
      )}

      <section class="recommend-sent-section">
        <p class="eyebrow">{t('recommend.sent_from_here')}</p>
        {sent.length ? (
          <div class="data-table">
            <table>
              <thead>
                <tr>
                  <th>{t('trash.item')}</th>
                  <th>{t('recommend.to')}</th>
                  <th class="hide-sm">{t('recommend.by')}</th>
                  <th class="hide-sm">{t('recommend.sent_on')}</th>
                  <th>{t('item.status')}</th>
                </tr>
              </thead>
              <tbody>
                {sent.map((r) => (
                  <tr>
                    <td>{r.ourItemId ? <a href={`/items/${r.ourItemId}`}>{r.title}</a> : r.title}</td>
                    <td>{r.householdName}</td>
                    <td class="hide-sm">{r.senderName ?? '—'}</td>
                    <td class="date hide-sm">{ledgerDate(r.createdAt)}</td>
                    <td>
                      <span class={SENT_PILL[r.status][0]}>{t(SENT_PILL[r.status][1])}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="muted">{t('recommend.sent_empty')}</p>
        )}
      </section>
      {/* what "Add to my want list" does: only while there's one to add, and a shelf to add it to (no shelf, no button) */}
      {received.length && shelves.length ? (
        <p class="muted">{t('recommend.want_note')}</p>
      ) : null}
    </>,
    shelves, // the sidebar's list too (§16 #68)
  );
});

/** Any member may dismiss one; it leaves the list for the whole household. */
recommendations.post('/recommendations/:id/dismiss', async (c) => {
  if (!(await enabled(c))) return c.notFound();
  const id = digits(c.req.param('id'));
  const moved = id ? await dismissRecommendation(c.env.DB, id, c.get('user').id) : false;
  return c.redirect(`/recommendations?done=${moved ? 'dismissed' : 'gone'}`);
});

/** The identifiers a recommendation kept, read back: only the known keys, each a whole id. */
function idsOf(json: string): RecommendIds {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return {};
  }
  const ids: RecommendIds = {};
  if (!raw || typeof raw !== 'object') return ids;
  for (const key of RECOMMEND_ID_KEYS) {
    const id = recommendId((raw as Record<string, unknown>)[key]);
    if (id !== null) ids[key] = id;
  }
  return ids;
}

/**
 * Onto the signed-in member's own want list, as the Add page's Want does it (§16 #53): a copy already in the catalog —
 * a record by its Discogs id, a game by its BGG id (existingForWant), or the item this same one of theirs went onto
 * before — takes the want; otherwise it joins as a Not owned item made from what they sent, its cover copied from their
 * /covers/, with the want in its insert's batch. Either way the recommendation is claimed in that same batch, from open
 * only, so a second click or another member's makes no second item or want (§16 #39, #58).
 */
recommendations.post('/recommendations/:id/want', async (c) => {
  if (!(await enabled(c))) return c.notFound();
  const id = digits(c.req.param('id'));
  const rec = id ? await getRecommendation(c.env.DB, id) : null;
  if (!rec || !rec.incoming || rec.status !== 'open') return c.redirect('/recommendations?done=gone');
  const form = await c.req.parseBody();
  const libraryId = digits(form['libraryId']);
  const shelf = libraryId ? await getLibrary(c.env.DB, libraryId) : null;
  if (!shelf) return c.redirect('/recommendations?done=shelf');
  const user = c.get('user');
  const ids = idsOf(rec.identifiers);

  const existing = (await existingForWant(c.env.DB, { mediaType: rec.mediaType, details: ids })) ?? (await wantedBefore(c.env.DB, rec));
  if (existing !== null) {
    const taken = await wantRecommendedAs(c.env.DB, rec.id, user.id, existing);
    return c.redirect(taken ? `/recommendations?done=wanted&item=${existing}` : '/recommendations?done=gone');
  }

  const connection = await getConnection(c.env.DB, rec.connectionId);
  if (!connection) return c.redirect('/recommendations?done=gone');
  // Only ever <their origin>/covers/<uuid> (coverUrl), fetched and kept here as any added item's cover is. Not for a
  // record: theirs may be the Discogs image an older Nalanda stored, so a record's cover is the Cover Art Archive's,
  // found by its artist and title, or none (§16 #67). Their /covers/ is their Worker: a copy that is offline (§16 #92)
  // asks it nothing, and the item joins without a cover — the Cover Art Archive is no household, and is asked as ever.
  const coverKey = isRecord(rec.mediaType)
    ? (await recordCover({ title: rec.title, creators: rec.creators }, (url) => storeCover(c.env.COVERS, url))).key
    : federationOffline(c.env)
      ? null
      : await storeCover(c.env.COVERS, coverUrl(connection.baseUrl, rec.coverKey), { followRedirects: false, local: isLocalInstance(c.req.url) });
  try {
    const itemId = await createItemWithTags(
      c.env.DB,
      {
        libraryId: shelf.id,
        mediaType: rec.mediaType,
        // another household's text, which may be up to twice as long as a title here: shortened at a word to fit,
        // as a provider's is — nobody here typed it (§16 #123)
        ...fitItemText({ title: rec.title, creators: rec.creators, published: rec.published }),
        coverKey,
        copies: 0, // Not owned, as a Want from a scan is
        details: JSON.stringify(ids),
        addedBy: user.id,
      },
      [],
      null,
      { wantedBy: user.id, before: claimRecommendation(c.env.DB, rec.id, user.id, null), after: [linkWantedItem(c.env.DB, rec.id)] },
    );
    return c.redirect(`/recommendations?done=wanted&item=${itemId}`);
  } catch (err) {
    c.executionCtx.waitUntil(deleteCover(c.env.COVERS, coverKey)); // nothing points at it
    // the claim failed the batch: someone answered it first
    if ((await getRecommendation(c.env.DB, rec.id))?.status !== 'open') return c.redirect('/recommendations?done=gone');
    throw err;
  }
});


export default recommendations;
