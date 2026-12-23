// Borrowing between connected households (docs/proposals/connections.md §7, §10): browsing a connection's
// shared shelves, asking to borrow, answering requests on the Loans page, and the Borrowed page.
//
// Shelves are read from the other household when a page opens and kept in this isolate's memory for a few
// minutes — never stored. Everything they send is untrusted: validated, rendered as escaped text, and covers
// load only from their own /covers/<uuid>.
import { Hono, type Context } from 'hono';
import type { Child, FC } from 'hono/jsx';
import {
  availability,
  deleteBorrowed,
  federationExport,
  getBorrowRequest,
  getConnection,
  getFederationSettings,
  hasPendingOutgoing,
  lendToConnection,
  listBorrowed,
  listConnections,
  pendingIncoming,
  recentOutgoing,
  requestToBorrow,
  sentToday,
  setRequestStatus,
} from '../db/federation';
import { MEDIA_TYPES } from '../db/schema';
import type { BorrowRequestRow, BorrowStatus, Connection, FederationSettings } from '../db/schema';
import { activeBorrows, borrowHistory, outwardName } from '../db/queries';
import type { AppEnv } from '../env';
import { MAX_BORROW_NOTE_CHARS, MAX_FIND_TITLE, MAX_SENT_PER_DAY, SHELF_CACHE_ENTRIES, SHELF_CACHE_MS } from '../federation/config';
import { parseSharedViews } from '../federation/feed';
import { getSigned } from '../federation/http';
import { coverUrl, isId, parseItemDetail, parseShelfItem, type ShelfItem } from '../federation/items';
import { loadIdentity, type Identity } from '../federation/keys';
import { borrowAccept, borrowDecline, borrowRequest, borrowWithdraw, type DirectedMessage } from '../federation/messages';
import { federationOffline } from '../federation/offline';
import { pushNow, pushQueued } from '../federation/outbox';
import { BookCredit, bookCredit, DiscogsAttribution, discogsLink } from '../views/attribution';
import type { StringKey } from '../i18n';
import { CoverFallback, DetailsList, Pagination, stars } from '../views/components';
import { mediaLabel, useI18n } from '../views/i18n';
import { cspAllowImages } from '../lib/csp';
import { page, PullNews, todayOf } from '../views/layout';
import { ledgerDate } from '../lib/dates';

const borrowing = new Hono<AppEnv>();

/** `offline`: this copy contacts no household (FEDERATION_OFFLINE, §16 #92) — the pages render, and say so instead of asking. */
type Enabled = { identity: Identity; settings: FederationSettings; offline: boolean };

async function enabled(c: Context<AppEnv>): Promise<Enabled | null> {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  if (!identity) return null;
  const settings = await getFederationSettings(c.env.DB);
  return settings ? { identity, settings, offline: federationOffline(c.env) } : null;
}

const digits = (raw: unknown) => (typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null);

// ---------- reading a connection's shelves ----------

const shelfCache = new Map<string, { value: unknown; expires: number }>();

/**
 * A signed GET to a connection, read through `parse` and kept in this isolate's memory for SHELF_CACHE_MS.
 * Shelves are read live and never stored (§7). Only an answer that validated is kept — never a raw body, and
 * never a failure, so a household that recovers is seen at once.
 */
async function readFromHousehold<T>(
  ctx: Enabled,
  connection: Connection,
  path: string,
  parse: (body: unknown) => T | null,
): Promise<{ status: number | null; value: T | null }> {
  if (ctx.offline) return { status: null, value: null }; // nothing asked of anyone (§16 #92)
  const key = `${connection.id}|${connection.baseUrl}|${path}`;
  const hit = shelfCache.get(key);
  if (hit && hit.expires > Date.now()) return { status: 200, value: hit.value as T };
  shelfCache.delete(key);
  const res = await getSigned(ctx.identity, ctx.settings.baseUrl, connection.baseUrl, path);
  const value = res?.status === 200 ? parse(res.body) : null;
  if (value !== null) {
    if (shelfCache.size >= SHELF_CACHE_ENTRIES) {
      const oldest = shelfCache.keys().next().value;
      if (oldest !== undefined) shelfCache.delete(oldest);
    }
    shelfCache.set(key, { value, expires: Date.now() + SHELF_CACHE_MS });
  }
  return { status: res?.status ?? null, value };
}

async function household(c: Context<AppEnv>): Promise<Connection | null> {
  const row = await getConnection(c.env.DB, Number(c.req.param('id')));
  return row?.status === 'active' ? row : null;
}

type Shelf = { name: string; total: number; page: number; pages: number; items: ShelfItem[] };

function parseShelf(value: unknown): Shelf | null {
  const v = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  const view = v?.view && typeof v.view === 'object' ? (v.view as Record<string, unknown>) : null;
  if (!v || !view || typeof view.name !== 'string' || view.name.length > 80 || !Array.isArray(v.items)) return null;
  const count = (n: unknown) => (Number.isSafeInteger(n) && (n as number) >= 0 ? (n as number) : null);
  const total = count(v.total);
  const current = count(v.page);
  const pages = count(v.pages);
  if (total === null || !current || !pages) return null;
  const items = v.items.slice(0, 100).map(parseShelfItem).filter((item): item is ShelfItem => item !== null);
  return { name: view.name, total, page: current, pages, items };
}

export const TheirCover: FC<{ baseUrl: string; coverKey: string | null; title: string; mediaType: ShelfItem['mediaType'] }> = (p) => {
  const { t } = useI18n();
  const url = coverUrl(p.baseUrl, p.coverKey);
  return url ? (
    <img
      class="cover-img"
      src={url}
      alt={t('cover.alt', { title: p.title })}
      loading="lazy"
      referrerpolicy="no-referrer"
      data-fallback={p.mediaType}
    />
  ) : (
    <CoverFallback type={p.mediaType} title={p.title} />
  );
};

/** A notice, not an error: a household being offline is ordinary, and vermilion stays for circulation and danger. */
const Unreachable: FC<{ connection: Connection; offline: boolean }> = ({ connection, offline }) => {
  const { t } = useI18n();
  return <article class="notice">{offline ? t('connections.offline') : t('household.unreachable', { household: connection.householdName })}</article>;
};

type Match = { view: number; item: ShelfItem };

function parseMatches(value: unknown): Match[] | null {
  const list = value && typeof value === 'object' ? (value as Record<string, unknown>).matches : null;
  if (!Array.isArray(list)) return null;
  return list.slice(0, 10).flatMap((m: unknown) => {
    const v = m && typeof m === 'object' ? (m as Record<string, unknown>) : {};
    const item = parseShelfItem(v.item);
    return isId(v.view) && item?.inCollection ? [{ view: v.view, item }] : [];
  });
}

/**
 * "Do your connections have it?" (ARCH.md §16 #129): the partial behind the button on a Not owned item and an Add
 * result. Asks every active connection at once, only when someone presses it, since asking tells them the title. Before
 * /households/:id, which would take "find" for an id.
 */
borrowing.get('/households/find', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const { t } = c.get('i18n');
  const title = c.req.query('title')?.trim().slice(0, MAX_FIND_TITLE) ?? '';
  const type = MEDIA_TYPES.find((m) => m === c.req.query('type'));
  if (!title || !type) return c.text(t('find.no_title'), 400);
  const households = (await listConnections(c.env.DB)).filter((h) => h.status === 'active');
  const path = `/federation/find?${new URLSearchParams({ type, title })}`;
  const answers = await Promise.all(households.map(async (h) => ({ h, ...(await readFromHousehold(ctx, h, path, parseMatches)) })));
  const names = (list: typeof answers) => list.map((a) => a.h.householdName).join(', ');
  const have = answers.filter((a) => a.value?.length);
  const without = answers.filter((a) => a.value && !a.value.length);
  const old = answers.filter((a) => !a.value && a.status === 404);
  const silent = answers.filter((a) => !a.value && a.status !== 404);
  return c.html(
    <>
      {have.length ? (
        <ul class="find-list">
          {have.flatMap(({ h, value }) =>
            value!.map(({ view, item }) => (
              <li>
                <a href={`/households/${h.id}/views/${view}/items/${item.id}`}>{item.title}</a>
                <small class="muted">
                  {[item.creators, h.householdName].filter(Boolean).join(' · ')}
                </small>
                {item.available ? <span class="pill done">{t('household.available')}</span> : <span class="pill lent">{t('household.out')}</span>}
              </li>
            )),
          )}
        </ul>
      ) : null}
      {ctx.offline ? (
        <p class="muted">{t('connections.offline')}</p>
      ) : (
        <>
          {!households.length ? <p class="muted">{t('find.none_connected')}</p> : null}
          {without.length ? <p class="muted">{t('find.not_shared', { households: names(without) })}</p> : null}
          {old.length ? <p class="muted">{t('find.old_version', { households: names(old) })}</p> : null}
          {silent.length ? <p class="muted">{t('find.no_answer', { households: names(silent) })}</p> : null}
        </>
      )}
    </>,
  );
});

/** The shelves a household shares. */
borrowing.get('/households/:id', async (c) => {
  const ctx = await enabled(c);
  const connection = ctx ? await household(c) : null;
  if (!ctx || !connection) return c.notFound();
  const { t, n } = c.get('i18n');
  const { value: views } = await readFromHousehold(ctx, connection, '/federation/views', parseSharedViews);
  return page(
    c,
    connection.householdName,
    <>
      <div class="page-head">
        <div>
          <h1>{connection.householdName}</h1>
          <span class="sub">{t('household.sub')}</span>
        </div>
      </div>
      {views === null ? (
        <Unreachable connection={connection} offline={ctx.offline} />
      ) : views.length === 0 ? (
        <p class="muted">{t('household.none_shared', { household: connection.householdName })}</p>
      ) : (
        <ul class="household-list">
          {views.map((v) => (
            <li>
              <a href={`/households/${connection.id}/views/${v.id}`}>{v.name}</a>
              <small class="muted">{n('household.items', v.itemCount)}</small>
            </li>
          ))}
        </ul>
      )}
      <p class="back-link">
        <a href="/borrowed">{t('household.back_borrowed')}</a>
      </p>
    </>,
  );
});

/** One page of a shared shelf, read live. */
borrowing.get('/households/:id/views/:viewId', async (c) => {
  const ctx = await enabled(c);
  const connection = ctx ? await household(c) : null;
  const viewId = digits(c.req.param('viewId'));
  if (!ctx || !connection || !viewId) return c.notFound();
  const { t, n } = c.get('i18n');
  const pageNum = digits(c.req.query('page')) ?? 1;
  const { status, value: shelf } = await readFromHousehold(ctx, connection, `/federation/shelf?view=${viewId}&page=${pageNum}`, parseShelf);
  const base = `/households/${connection.id}/views/${viewId}`;
  cspAllowImages(c, [connection.baseUrl]); // their covers are on their instance: this page's policy names it (§16 #118)
  return page(
    c,
    shelf ? `${shelf.name} · ${connection.householdName}` : connection.householdName,
    <>
      <div class="page-head">
        <div>
          <h1>{shelf?.name ?? connection.householdName}</h1>
          <span class="sub">
            {connection.householdName.toUpperCase()}
            {` · ${shelf ? n('shelf.sub', shelf.total) : t(status === 404 ? 'household.sub_gone' : 'household.sub_unreachable')}`}
          </span>
        </div>
      </div>
      {status === 404 ? (
        <p class="muted">{t('household.shelf_gone', { household: connection.householdName })}</p>
      ) : !shelf ? (
        <Unreachable connection={connection} offline={ctx.offline} />
      ) : (
        <>
          <div class="item-grid">
            {shelf.items.map((item) => (
              <a href={`${base}/items/${item.id}`} class="item-card">
                <div class="item-cover">
                  <TheirCover baseUrl={connection.baseUrl} coverKey={item.coverKey} title={item.title} mediaType={item.mediaType} />
                </div>
                <div class="item-meta">
                  <strong>{item.title}</strong>
                  {item.creators ? <small>{item.creators}</small> : null}
                  <span class="mline">
                    {item.rating ? <span class="rating">{stars(item.rating)}</span> : null}
                    {item.available ? (
                      <span class="pill done">{t('household.available')}</span>
                    ) : item.inCollection ? (
                      <span class="pill lent">{t('household.out')}</span>
                    ) : (
                      <span class="pill ghost">{t('pill.not_owned')}</span>
                    )}
                    {/* their household wants it (§16 #53) — a boolean from them, rendered as our own fixed text */}
                    {item.wanted && !item.inCollection ? <span class="pill wanted">{t('pill.wanted')}</span> : null}
                  </span>
                </div>
              </a>
            ))}
          </div>
          <Pagination page={shelf.page} pages={shelf.pages} makeHref={(p) => `${base}?page=${p}`} />
        </>
      )}
      <p class="back-link">
        <a href={`/households/${connection.id}`}>← {connection.householdName}</a>
      </p>
    </>,
  );
});

/** One of their books, read live, with a request form while a copy is free. */
borrowing.get('/households/:id/views/:viewId/items/:itemId', async (c) => {
  const ctx = await enabled(c);
  const connection = ctx ? await household(c) : null;
  const viewId = digits(c.req.param('viewId'));
  const itemId = digits(c.req.param('itemId'));
  const i18n = c.get('i18n');
  const { t } = i18n;
  if (!ctx || !connection || !viewId || !itemId) return c.notFound();
  const { status, value: item } = await readFromHousehold(ctx, connection, `/federation/item?view=${viewId}&id=${itemId}`, parseItemDetail);
  const back = `/households/${connection.id}/views/${viewId}`;
  if (!item) {
    return page(
      c,
      connection.householdName,
      <>
        <div class="page-head">
          <div>
            <h1>{connection.householdName}</h1>
            <span class="sub">{t(status === 404 ? 'household.sub_gone' : 'household.sub_unreachable')}</span>
          </div>
        </div>
        {status === 404 ? <p class="muted">{t('household.item_gone')}</p> : <Unreachable connection={connection} offline={ctx.offline} />}
        <p class="back-link">
          <a href={back}>{t('household.back_shelf')}</a>
        </p>
      </>,
    );
  }
  const asked = await hasPendingOutgoing(c.env.DB, connection.id, item.id, item.stamp);
  // §16 #63: their record's pressing came from Discogs; the credit links by the release id alone, digits only
  const discogs = discogsLink(item);
  const books = bookCredit(item, item.details);
  cspAllowImages(c, [connection.baseUrl]); // their cover is on their instance: this page's policy names it (§16 #118)
  return page(
    c,
    `${item.title} · ${connection.householdName}`,
    <article class="item-detail">
      <div class="item-detail-cover">
        <TheirCover baseUrl={connection.baseUrl} coverKey={item.coverKey} title={item.title} mediaType={item.mediaType} />
      </div>
      <div class="item-detail-body">
        <hgroup>
          <h1>{item.title}</h1>
          {item.creators ? <p>{item.creators}</p> : null}
        </hgroup>
        {item.tags.length ? (
          <p>
            {item.tags.map((tag) => (
              <span class="tag">{tag}</span>
            ))}
          </p>
        ) : null}
        <dl class="props">
          <dt>{t('household.from')}</dt>
          <dd>{connection.householdName}</dd>
          <dt>{t('item.type')}</dt>
          <dd>{mediaLabel(i18n, item.mediaType)}</dd>
          {item.rating ? (
            <>
              <dt>{t('item.rating')}</dt>
              <dd>
                <span class="rating">{stars(item.rating)}</span>
              </dd>
            </>
          ) : null}
          {item.readCount !== null && item.readCount >= 2 ? (
            <>
              <dt>{t('share.read')}</dt>
              <dd class="mono">{t('share.read_times', { count: item.readCount })}</dd>
            </>
          ) : null}
          {item.published ? (
            <>
              <dt>{t('item.published')}</dt>
              <dd>{item.published}</dd>
            </>
          ) : null}
          {item.publisher ? (
            <>
              <dt>{t('item.publisher')}</dt>
              <dd>{item.publisher}</dd>
            </>
          ) : null}
        </dl>
        {item.description ? <p class="prewrap">{item.description}</p> : null}
        {Object.keys(item.details).length ? (
          <div class="detail-section">
            <p class="eyebrow">{t('item.details')}</p>
            <DetailsList details={item.details} fromConnection />
          </div>
        ) : null}
        {discogs ? <DiscogsAttribution href={discogs} /> : null}
        {/* §16 #134: their book's details, credited as this household's are; `coverUrl`/`coverKey` aside, by its description */}
        {books ? <BookCredit credit={books} /> : null}
        {item.reviews?.length ? (
          // §16 #45: their household shares names — everyone's rating and review, names as escaped text
          <div class="detail-section">
            <p class="eyebrow">{t('household.ratings_reviews')}</p>
            <ol class="member-reviews">
              {item.reviews.map((r) => (
                <li>
                  <p class="review-by">
                    <span class="reviewer">{r.by ?? t('share.a_member')}</span>
                    {r.rating ? <span class="rating">{stars(r.rating)}</span> : null}
                  </p>
                  {r.review ? <p class="prewrap">{r.review}</p> : null}
                </li>
              ))}
            </ol>
          </div>
        ) : item.review ? (
          <div class="detail-section">
            <p class="eyebrow">{t('household.review')}</p>
            <p class="prewrap">{item.review}</p>
          </div>
        ) : null}
        <div class={item.available ? 'circulation free' : 'circulation'}>
          <p class="eyebrow">{t('household.borrowing')}</p>
          {asked ? (
            <p class="muted">{t('household.asked')}</p>
          ) : item.available ? (
            <form method="post" action={`/households/${connection.id}/requests`} class="request-form">
              <input type="hidden" name="viewId" value={String(viewId)} />
              <input type="hidden" name="itemId" value={String(item.id)} />
              <textarea
                name="note"
                rows={2}
                maxlength={MAX_BORROW_NOTE_CHARS}
                placeholder={t('household.note_placeholder')}
                aria-label={t('household.note')}
              ></textarea>
              <button type="submit">{t('household.ask')}</button>
            </form>
          ) : item.inCollection ? (
            <p class="muted">{t('household.all_out')}</p>
          ) : (
            <p class="muted">{t(item.wanted ? 'household.wanted_nothing' : 'household.catalogued_nothing')}</p>
          )}
        </div>
        <p class="back-link">
          <a href={back}>{t('household.back_shelf')}</a>
        </p>
      </div>
    </article>,
  );
});

/** Ask to borrow: checked against their current answer, and sent at once so the member knows. */
borrowing.post('/households/:id/requests', async (c) => {
  const ctx = await enabled(c);
  const connection = ctx ? await household(c) : null;
  if (!ctx || !connection) return c.notFound();
  const { t } = c.get('i18n');
  const form = await c.req.parseBody();
  const viewId = digits(form['viewId']);
  const itemId = digits(form['itemId']);
  const rawNote = typeof form['note'] === 'string' ? form['note'].replace(/\r\n?/g, '\n').trim() : '';
  if (!viewId || !itemId || !isId(itemId) || rawNote.length > MAX_BORROW_NOTE_CHARS) return c.redirect('/borrowed');
  // this household's own daily limit of messages to them, kept as comments and recommendations keep it — before
  // asking them anything, so a request past it is neither sent nor queued
  if ((await sentToday(c.env.DB, connection.id)) >= MAX_SENT_PER_DAY) {
    return renderBorrowed(c, ctx, { error: t('household.day_limit', { household: connection.householdName }) });
  }
  if (ctx.offline) return renderBorrowed(c, ctx, { error: t('connections.offline') }); // neither asked nor queued (§16 #92)

  // Their current word, not a cached page: the title kept, and whether a copy is still free.
  const res = await getSigned(ctx.identity, ctx.settings.baseUrl, connection.baseUrl, `/federation/item?view=${viewId}&id=${itemId}`);
  const item = res?.status === 200 ? parseItemDetail(res.body) : null;
  if (!item || !item.available) {
    return renderBorrowed(c, ctx, {
      error: t(item ? 'household.not_available' : 'household.not_sent', { household: connection.householdName }),
    });
  }
  if (await hasPendingOutgoing(c.env.DB, connection.id, item.id, item.stamp)) return c.redirect('/borrowed');

  const user = c.get('user');
  // a display name while names are on for connections, else "A member" — never the username (§16 #45)
  const message = borrowRequest(ctx.settings.baseUrl, item.id, item.stamp, await outwardName(c.env.DB, user.id), rawNote || null);
  // stored and queued together, unless one for this book is already waiting (a double submit); a refusal
  // declines it and takes it out of the outbox, also together
  const requestId = await requestToBorrow(
    c.env.DB,
    {
      activityId: message.id,
      connectionId: connection.id,
      incoming: false,
      theirItemId: item.id,
      theirItemStamp: item.stamp,
      theirViewId: viewId,
      itemTitle: item.title,
      coverKey: item.coverKey,
      requesterName: user.username, // inside, as everywhere in the app; the connection gets message.requester
      requesterId: user.id,
      note: message.note,
    },
    message,
  );
  if (requestId === null) return c.redirect('/borrowed');
  // refused in their inbox's own words: declined here and gone from the outbox; anything else — delivered, or an
  // answer that settles nothing — leaves the request waiting on its page
  if ((await pushNow(c, ctx.identity, ctx.settings, connection, message)) === 'refused') {
    return renderBorrowed(c, ctx, { error: t('household.refused', { household: connection.householdName }) });
  }
  return c.redirect('/borrowed');
});

borrowing.post('/borrow-requests/:id/withdraw', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const request = await getBorrowRequest(c.env.DB, Number(c.req.param('id')));
  if (!request || request.incoming) return c.redirect('/borrowed');
  const connection = await getConnection(c.env.DB, request.connectionId);
  await moveAndTell(c, ctx, request, 'withdraw', connection, borrowWithdraw(ctx.settings.baseUrl, request.activityId));
  return c.redirect('/borrowed');
});

/** Lend: an ordinary loan to "name (their library)", while a copy is still free. Any member may. */
borrowing.post('/borrow-requests/:id/accept', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const request = await getBorrowRequest(c.env.DB, Number(c.req.param('id')));
  const connection = request ? await getConnection(c.env.DB, request.connectionId) : null;
  if (!request?.incoming || request.status !== 'pending' || connection?.status !== 'active') return c.redirect('/loans');

  const form = await c.req.parseBody();
  const dueOn = typeof form['dueOn'] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(form['dueOn']) ? form['dueOn'] : null;
  const loanedOn = todayOf(c); // the device's day (§16 #69), on the loan and in the message alike
  const message = borrowAccept(ctx.settings.baseUrl, request.activityId, loanedOn, dueOn);
  const loanId = await lendToConnection(c.env.DB, request, `${request.requesterName} (${connection.householdName})`, loanedOn, dueOn, message);
  if (loanId) pushQueued(c, ctx.identity, ctx.settings, connection, message);
  return c.redirect('/loans');
});

borrowing.post('/borrow-requests/:id/decline', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const request = await getBorrowRequest(c.env.DB, Number(c.req.param('id')));
  if (!request?.incoming) return c.redirect('/loans');
  const connection = await getConnection(c.env.DB, request.connectionId);
  await moveAndTell(c, ctx, request, 'decline', connection, borrowDecline(ctx.settings.baseUrl, request.activityId));
  return c.redirect('/loans');
});

/**
 * Moves a pending request on and, while the connection is active, tells them — queued in the same batch as
 * the change, so it can't be made here and never sent there.
 */
async function moveAndTell(
  c: Context<AppEnv>,
  ctx: Enabled,
  request: BorrowRequestRow,
  event: 'withdraw' | 'decline',
  connection: Connection | null,
  message: DirectedMessage,
): Promise<void> {
  if (connection?.status !== 'active') {
    await setRequestStatus(c.env.DB, request.id, event);
    return;
  }
  if (await setRequestStatus(c.env.DB, request.id, event, { send: { connectionId: connection.id, message } })) {
    pushQueued(c, ctx.identity, ctx.settings, connection, message);
  }
}

// ---------- the Borrowed page ----------

const STATUS_PILL: Record<BorrowStatus, [string, StringKey]> = {
  pending: ['pill', 'borrowed.status_waiting'],
  accepted: ['pill done', 'borrowed.status_lent'],
  declined: ['pill dropped', 'borrowed.status_declined'],
  withdrawn: ['pill ghost', 'borrowed.status_withdrawn'],
};

/**
 * The Borrowed page (ARCH.md §16 #82): what is borrowed from people not on Nalanda — for every household — and, where
 * connections are enabled (`ctx`), what is borrowed from connected households, the requests and their shelves.
 */
async function renderBorrowed(c: Context<AppEnv>, ctx: Enabled | null, flash: { error?: string } = {}) {
  const [plain, plainPast, borrowed, requests, connections] = await Promise.all([
    activeBorrows(c.env.DB),
    borrowHistory(c.env.DB, 100),
    ctx ? listBorrowed(c.env.DB) : Promise.resolve([] as Awaited<ReturnType<typeof listBorrowed>>),
    ctx ? recentOutgoing(c.env.DB, 30) : Promise.resolve([] as Awaited<ReturnType<typeof recentOutgoing>>),
    ctx ? listConnections(c.env.DB) : Promise.resolve([] as Awaited<ReturnType<typeof listConnections>>),
  ]);
  const now = borrowed.filter((b) => !b.returnedOn);
  const returned = borrowed.filter((b) => b.returnedOn);
  const households = connections.filter((row) => row.status === 'active');
  const waiting = requests.filter((r) => r.status === 'pending').length;
  const todayStr = todayOf(c);
  const { t } = c.get('i18n');

  return page(
    c,
    t('nav.borrowed'),
    <>
      {/* opening this page no longer pulls connections' outboxes itself — a GET writes nothing (§16 #120): it asks, once shown */}
      {ctx && !ctx.offline ? <PullNews back="/borrowed" /> : null}
      <div class="page-head">
        <div>
          <h1>{t('nav.borrowed')}</h1>
          <span class="sub">
            {ctx
              ? t('borrowed.sub_connected', { people: plain.length, connections: now.length, waiting })
              : t('borrowed.sub', { people: plain.length })}
          </span>
        </div>
      </div>
      {flash.error ? <p class="error" role="alert">{flash.error}</p> : null}

      <section>
        <p class="eyebrow">{t('borrowed.from_people')}</p>
        {plain.length ? (
          <div class="data-table cards">
            <table>
              <thead>
                <tr>
                  <th>{t('trash.item')}</th>
                  <th>{t('household.from')}</th>
                  <th class="hide-sm">{t('loans.since')}</th>
                  <th>{t('borrowed.due_back')}</th>
                  <th class="actions-cell"><span class="sr-only">{t('trash.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {plain.map((b) => {
                  const overdue = !!(b.dueOn && b.dueOn < todayStr);
                  return (
                    <tr>
                      <td>
                        <a href={`/items/${b.itemId}`}>
                          <strong>{b.itemTitle}</strong>
                        </a>
                      </td>
                      <td data-label={t('household.from')}>
                        {b.lender}
                        {b.contact ? <small class="muted"> · {b.contact}</small> : null}
                      </td>
                      <td class="date hide-sm" data-label={t('loans.since')}>
                        {b.borrowedOn}
                      </td>
                      <td class="date due-cell" data-label={t('borrowed.due_back')}>
                        <span>{b.dueOn ?? '—'}</span>
                        {overdue ? (
                          <>
                            {' '}
                            <span class="pill overdue">{t('pill.overdue')}</span>
                          </>
                        ) : null}
                      </td>
                      <td class="actions-cell">
                        <form method="post" action={`/borrows/${b.id}/return`}>
                          <button type="submit" class="btn">
                            {t('item.mark_returned')}
                          </button>
                        </form>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="muted">{t('borrowed.empty')}</p>
        )}
      </section>

      {plainPast.length ? (
        <section>
          <p class="eyebrow">{t('borrowed.returned_people')}</p>
          <div class="data-table">
            <table>
              <thead>
                <tr>
                  <th>{t('trash.item')}</th>
                  <th>{t('household.from')}</th>
                  <th class="hide-sm">{t('borrowed.borrowed_on')}</th>
                  <th>{t('loans.returned')}</th>
                </tr>
              </thead>
              <tbody>
                {plainPast.map((b) => (
                  <tr>
                    <td>
                      <a href={`/items/${b.itemId}`}>{b.itemTitle}</a>
                    </td>
                    <td>{b.lender}</td>
                    <td class="date hide-sm">{b.borrowedOn}</td>
                    <td class="date">{b.returnedOn}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {ctx ? (
        <>
      <section>
        <p class="eyebrow">{t('borrowed.from_connections')}</p>
        {now.length ? (
          <div class="data-table">
            <table>
              <thead>
                <tr>
                  <th>{t('media.book')}</th>
                  <th>{t('household.from')}</th>
                  <th class="hide-sm">{t('loans.since')}</th>
                  <th>{t('item.due')}</th>
                </tr>
              </thead>
              <tbody>
                {now.map((b) => (
                  <tr>
                    <td>
                      <strong>{b.title}</strong>
                    </td>
                    <td>{b.householdName}</td>
                    <td class="date hide-sm">{b.borrowedOn}</td>
                    <td class="date due-cell">
                      <span>{b.dueOn ?? '—'}</span>
                      {b.dueOn && b.dueOn < todayStr ? (
                        <>
                          {' '}
                          <span class="pill overdue">{t('pill.overdue')}</span>
                        </>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="muted">{t('borrowed.none_connections')}</p>
        )}
      </section>

      <section>
        <p class="eyebrow">{t('borrowed.requests')}</p>
        {requests.length ? (
          <div class="data-table cards">
            <table>
              <thead>
                <tr>
                  <th>{t('media.book')}</th>
                  <th>{t('household.from')}</th>
                  <th class="hide-sm">{t('borrowed.asked_on')}</th>
                  <th>{t('item.status')}</th>
                  <th class="actions-cell"><span class="sr-only">{t('trash.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {requests.map((r) => (
                  <tr>
                    <td>
                      <strong>{r.itemTitle}</strong>
                    </td>
                    <td data-label={t('household.from')}>{r.householdName}</td>
                    <td class="date hide-sm" data-label={t('borrowed.asked_on')}>
                      {ledgerDate(r.createdAt)}
                    </td>
                    <td data-label={t('item.status')}>
                      {r.returned ? (
                        <span class="pill ghost">{t('borrowed.status_returned')}</span>
                      ) : (
                        <span class={STATUS_PILL[r.status][0]}>{t(STATUS_PILL[r.status][1])}</span>
                      )}
                    </td>
                    <td class="actions-cell">
                      {r.status === 'pending' ? (
                        <div class="inline-form">
                          <form method="post" action={`/borrow-requests/${r.id}/withdraw`} class="inline">
                            <button type="submit" class="btn">
                              {t('borrowed.withdraw')}
                            </button>
                          </form>
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="muted">
            {t(households.length ? 'borrowed.requests_empty' : 'borrowed.requests_unconnected')}
          </p>
        )}
      </section>

      <section>
        <p class="eyebrow">{t('borrowed.browse')}</p>
        {households.length ? (
          <ul class="household-list">
            {households.map((h) => (
              <li>
                <a href={`/households/${h.id}`}>{h.householdName}</a>
              </li>
            ))}
          </ul>
        ) : (
          <p class="muted">{t('borrowed.no_households')}</p>
        )}
      </section>

      {returned.length ? (
        <section>
          <p class="eyebrow">{t('borrowed.returned')}</p>
          <div class="data-table cards">
            <table>
              <thead>
                <tr>
                  <th>{t('media.book')}</th>
                  <th>{t('household.from')}</th>
                  <th>{t('loans.returned')}</th>
                  <th class="actions-cell"><span class="sr-only">{t('trash.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {returned.map((b) => (
                  <tr>
                    <td>
                      <strong>{b.title}</strong>
                    </td>
                    <td data-label={t('household.from')}>{b.householdName}</td>
                    <td class="date" data-label={t('loans.returned')}>
                      {b.returnedOn}
                    </td>
                    <td class="actions-cell">
                      <div class="inline-form">
                        <form method="post" action={`/borrowed/${b.id}/remove`} class="inline">
                          <button type="submit" class="btn">
                            {t('shelf.remove')}
                          </button>
                        </form>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {c.get('user').role === 'admin' ? (
        <p class="muted">
          <a href="/federation/export.json">{t('borrowed.export')}</a>
        </p>
      ) : null}
        </>
      ) : null}
    </>,
  );
}

// for every household (§16 #82): without connections, the page is what is borrowed from people
borrowing.get('/borrowed', async (c) => renderBorrowed(c, await enabled(c)));

borrowing.post('/borrowed/:id/remove', async (c) => {
  if (!(await enabled(c))) return c.notFound();
  await deleteBorrowed(c.env.DB, Number(c.req.param('id')));
  return c.redirect('/borrowed');
});

/** Connections data as a download for admins: active connections, views, following, comments, borrowing. Never keys. */
borrowing.get('/federation/export.json', async (c) => {
  if (!(await enabled(c))) return c.notFound();
  if (c.get('user').role !== 'admin') return c.text(c.get('i18n').t('borrowed.admins_only'), 403);
  return c.json(await federationExport(c.env.DB), 200, {
    'content-disposition': 'attachment; filename="nalanda-connections.json"',
  });
});

/**
 * Requests from connections, for the top of the Loans page — null unless connections are enabled, so the page is
 * otherwise unchanged. With them enabled it carries the form that asks for connections' outboxes to be pulled once
 * the page is shown (§16 #120: opening Loans used to start that pull itself), and the requests when someone is waiting.
 */
export async function loanRequestsSection(c: Context<AppEnv>): Promise<Child | null> {
  const ctx = await enabled(c);
  if (!ctx) return null;
  const pull = ctx.offline ? null : <PullNews back="/loans" />;
  const requests = await pendingIncoming(c.env.DB);
  if (!requests.length) return pull;
  const { t } = c.get('i18n');
  const free = await availability(
    c.env.DB,
    requests.map((r) => r.item),
  );
  return (
    <>
    {pull}
    <section>
      <p class="eyebrow">{t('loans.requests')}</p>
      <div class="data-table cards">
        <table>
          <thead>
            <tr>
              <th>{t('trash.item')}</th>
              <th>{t('household.from')}</th>
              <th class="hide-sm">{t('borrowed.asked_on')}</th>
              <th class="actions-cell"><span class="sr-only">{t('trash.actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {requests.map((r) => (
              <tr>
                <td>
                  <a href={`/items/${r.item.id}`}>
                    <strong>{r.item.title}</strong>
                  </a>
                  {r.note ? (
                    <>
                      <br />
                      <small class="prewrap">{r.note}</small>
                    </>
                  ) : null}
                </td>
                <td data-label={t('household.from')}>
                  {r.requesterName}
                  <small class="muted"> · {r.householdName}</small>
                </td>
                <td class="date hide-sm" data-label={t('borrowed.asked_on')}>
                  {ledgerDate(r.createdAt)}
                </td>
                <td class="actions-cell">
                  <div class="request-actions">
                    {free.get(r.item.id) ? (
                      <form method="post" action={`/borrow-requests/${r.id}/accept`} class="inline-form">
                        <input type="date" name="dueOn" aria-label={t('item.due_date')} />
                        <button type="submit">{t('item.lend')}</button>
                      </form>
                    ) : (
                      <small class="muted">{t('loans.no_copy_free')}</small>
                    )}
                    <form method="post" action={`/borrow-requests/${r.id}/decline`} class="inline">
                      <button type="submit" class="btn-danger">
                        {t('loans.decline')}
                      </button>
                    </form>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
    </>
  );
}

export default borrowing;
