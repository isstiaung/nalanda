// The Connections admin page (docs/proposals/connections.md §3, §5). Session-authenticated,
// admin-only, and 404 while connections are disabled — to a household without a federation key
// this route doesn't exist.
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { Child, FC } from 'hono/jsx';
import {
  activateConnection,
  applyLifecycle,
  countConnections,
  countConnectionViews,
  countItemsInView,
  countOpenInvites,
  createConnection,
  createConnectionView,
  createInvite,
  createSubscription,
  deleteConnection,
  deleteConnectionView,
  deleteSubscription,
  getConnection,
  getConnectionByBaseUrl,
  getFederationSettings,
  getSubscription,
  listConnections,
  listConnectionViews,
  listInvites,
  listSubscriptions,
  pruneOrphanThreads,
  purgeSubscription,
  revokeInvite,
  saveFederationSettings,
  storageByConnection,
  updateSubscription,
  type SubscriptionSettings,
  type SubscriptionWithUsage,
} from '../db/federation';
import { getLibrary, getSiteSettings, listLibraries, setGoalsToConnections, updateSiteSettings } from '../db/queries';
import {
  ITEM_STATUSES,
  MEDIA_TYPES,
  type Connection,
  type ConnectionInvite,
  type ConnectionStatus,
  type ConnectionView,
  type FederationSettings,
  type ItemStatus,
  type Library,
  type MediaType,
} from '../db/schema';
import type { AppEnv } from '../env';
import {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_PULL_INTERVAL,
  DEFAULT_RETENTION_DAYS,
  INVITE_TTL_DAYS,
  MAX_ACTIVE_CONNECTIONS,
  MAX_CONNECTION_VIEWS,
  MAX_HOUSEHOLD_NAME,
  MAX_RETENTION_DAYS,
  MAX_STORED_ENTRIES_PER_CONNECTION,
  MAX_VIEW_NAME,
  MIN_MAX_ENTRIES,
  PULL_INTERVALS,
  type PullInterval,
} from '../federation/config';
import { estimateBytes, fetchSharedViews, formatBytes, perMonth, type SharedView } from '../federation/feed';
import {
  cleanHouseholdName,
  fetchDescriptor,
  inviteLink,
  isHouseholdName,
  normaliseBaseUrl,
  parseInviteLink,
  postSigned,
} from '../federation/http';
import { isId } from '../federation/items';
import { loadIdentity, type Identity } from '../federation/keys';
import { connectRequest, inboxMessage, type InboxType } from '../federation/messages';
import { federationOffline } from '../federation/offline';
import { forgetPeer } from '../federation/peers';
import { clearSharedViewsCache } from '../federation/routes';
import { hashToken, newInviteToken } from '../federation/tokens';
import type { StringKey, Translator } from '../i18n';
import { en } from '../i18n/strings';
import { Fill, mediaLabel, statusLabel, useI18n } from '../views/i18n';
import { page } from '../views/layout';
import { ledgerDate, ledgerDateTime } from '../lib/dates';

const connections = new Hono<AppEnv>();

const gate: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!(await loadIdentity(c.env.FEDERATION_PRIVATE_KEY))) return c.notFound();
  if (c.get('user').role !== 'admin') return c.text(c.get('i18n').t('shares.admins_only'), 403);
  await next();
};
connections.use('/connections', gate);
connections.use('/connections/*', gate);

// SQLite's datetime('now') format, in UTC, for comparing with stored timestamps
const sqlNow = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function inviteState(invite: ConnectionInvite): 'used' | 'expired' | 'unused' {
  if (invite.usedAt) return 'used';
  return invite.expiresAt <= sqlNow() ? 'expired' : 'unused';
}

type Flash = { minted?: string; error?: string; notice?: string };

type PageProps = Flash & {
  settings: FederationSettings | null;
  identity: Identity;
  offline: boolean; // FEDERATION_OFFLINE is set (§16 #92): the page says so, since nothing here will reach anyone
  origin: string;
  invites: ConnectionInvite[];
  connections: Connection[];
  views: Array<ConnectionView & { itemCount: number }>;
  libraries: Library[];
  storage: Map<number, { entries: number; bytes: number }>;
  progressToConnections: boolean;
  namesToConnections: boolean;
  goalsToConnections: boolean;
};

// Peer household names come from the peer's own server. They are only ever rendered as text,
// which hono/jsx escapes — never inside an inline handler (a form's onsubmit calling confirm('…')), where
// the browser decodes HTML escapes back into quotes before running the script.
const ConnectionTable: FC<{
  title: string;
  hint?: string;
  rows: Connection[];
  since: (row: Connection) => string;
  actions: (row: Connection) => unknown;
}> = ({ title, hint, rows, since, actions }) => {
  const { t } = useI18n();
  return rows.length ? (
    <section class="fed-section section-gap">
      <p class="eyebrow">{title}</p>
      {hint ? <p class="muted">{hint}</p> : null}
      <div class="data-table cards">
        <table>
          <thead>
            <tr>
              <th>{t('connections.library')}</th>
              <th class="hide-sm">{t('connections.address')}</th>
              <th class="hide-sm">{t('connections.since')}</th>
              <th class="actions-cell"><span class="sr-only">{t('members.actions')}</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr>
                <td>
                  <strong>{row.householdName}</strong>
                </td>
                <td class="hide-sm mono break-anywhere" data-label={t('connections.address')}>
                  {row.baseUrl}
                </td>
                <td class="date hide-sm" data-label={t('connections.since')}>
                  {ledgerDate(since(row))}
                </td>
                <td class="actions-cell">
                  {/* one flex row, so each pair sits the same 0.5rem apart as on /shares and /loans */}
                  <div class="inline-form">{actions(row)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  ) : null;
};

/** "Books · Completed · Owned" — how a connection view's filters read. */
function scopeLabel(i18n: Translator, v: ConnectionView): string {
  const parts: string[] = [];
  if (v.mediaType) parts.push(mediaLabel(i18n, v.mediaType));
  if (v.status) parts.push(statusLabel(i18n, v.status));
  if (v.owned !== null) parts.push(i18n.t(v.owned ? 'pill.owned' : 'pill.not_owned'));
  return parts.length ? parts.join(' · ') : i18n.t('connections.everything');
}

const SharedViews: FC<{
  views: PageProps['views'];
  libraries: Library[];
  progressToConnections: boolean;
  namesToConnections: boolean;
  goalsToConnections: boolean;
}> = ({ views, libraries, progressToConnections, namesToConnections, goalsToConnections }) => {
  const i18n = useI18n();
  const { t } = i18n;
  const shelfName = new Map(libraries.map((l) => [l.id, l.name]));
  return (
    <section class="fed-section section-gap">
      <p class="eyebrow">{t('connections.shared_title')}</p>
      <p class="muted">{t(progressToConnections ? 'connections.shared_note_progress' : 'connections.shared_note')}</p>
      <form method="post" action="/connections/progress-sharing" class="switch-form">
        <label>
          <input type="checkbox" name="progressToConnections" value="on" checked={progressToConnections} /> {t('connections.progress_label')}
        </label>
        <p class="muted">{t('connections.progress_note')}</p>
        <button type="submit">{t('members.save')}</button>
      </form>
      <form method="post" action="/connections/names-sharing" class="switch-form" id="names-to-connections">
        <label>
          <input type="checkbox" name="namesToConnections" value="on" checked={namesToConnections} /> {t('connections.names_label')}
        </label>
        <p class="muted">
          <Fill text={t('connections.names_note')} with={{ display_name: <strong>{t('members.display_name_word')}</strong> }} />
        </p>
        <button type="submit">{t('members.save')}</button>
      </form>
      {/* §16 #49: a goal entry is always signed, so this switch only means anything while names go out — greyed and
          inert until then, and the server serves no goal entry without names whatever it holds */}
      <form
        method="post"
        action="/connections/goals-sharing"
        class={namesToConnections ? 'switch-form' : 'switch-form switch-off'}
        id="goals-to-connections"
      >
        <label>
          <input
            type="checkbox"
            name="goalsToConnections"
            value="on"
            checked={goalsToConnections}
            disabled={!namesToConnections}
          />{' '}
          {t('connections.goals_label')}
        </label>
        <p class="muted">
          {namesToConnections ? null : (
            <>
              <Fill text={t('connections.goals_needs_names')} with={{ only: <strong>{t('connections.goals_needs_names_only')}</strong> }} />{' '}
            </>
          )}
          {t('connections.goals_note')}
        </p>
        <button type="submit" disabled={!namesToConnections}>
          {t('members.save')}
        </button>
      </form>
      {views.length ? (
        <div class="data-table cards">
          <table>
            <thead>
              <tr>
                <th>{t('connections.view')}</th>
                <th class="hide-sm">{t('column.shelf')}</th>
                <th>{t('connections.scope')}</th>
                <th>{t('overview.items')}</th>
                <th class="actions-cell"><span class="sr-only">{t('members.actions')}</span></th>
              </tr>
            </thead>
            <tbody>
              {views.map((v) => (
                <tr>
                  <td>
                    <strong>{v.name}</strong>
                  </td>
                  <td class="hide-sm" data-label={t('column.shelf')}>
                    {v.libraryId === null ? <span class="muted">{t('connections.all_shelves')}</span> : (shelfName.get(v.libraryId) ?? '—')}
                  </td>
                  <td data-label={t('connections.scope')}>
                    <span class="pill">{scopeLabel(i18n, v)}</span>
                  </td>
                  <td class="num" data-label={t('overview.items')}>
                    {v.itemCount}
                  </td>
                  <td class="actions-cell">
                    <form method="post" action={`/connections/views/${v.id}/delete`} class="inline">
                      <button class="btn-danger" type="submit">
                        {t('connections.stop_sharing')}
                      </button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {views.length < MAX_CONNECTION_VIEWS ? (
        <form method="post" action="/connections/views" class="inline-form view-form">
          <input name="name" placeholder={t('connections.view_name_placeholder')} maxlength={MAX_VIEW_NAME} aria-label={t('shelf.view_name')} required />
          <select name="libraryId" aria-label={t('column.shelf')}>
            <option value="">{t('connections.all_shelves')}</option>
            {libraries.map((l) => (
              <option value={String(l.id)}>{l.name}</option>
            ))}
          </select>
          <select name="mediaType" aria-label={t('filter.type')}>
            <option value="">{t('connections.any_type')}</option>
            {MEDIA_TYPES.map((type) => (
              <option value={type}>{mediaLabel(i18n, type)}</option>
            ))}
          </select>
          <select name="status" aria-label={t('filter.status')}>
            <option value="">{t('connections.any_status')}</option>
            {ITEM_STATUSES.map((st) => (
              <option value={st}>{statusLabel(i18n, st)}</option>
            ))}
          </select>
          <select name="owned" aria-label={t('filter.holding')}>
            <option value="">{t('connections.any_holding')}</option>
            <option value="1">{t('pill.owned')}</option>
            <option value="0">{t('pill.not_owned')}</option>
          </select>
          <button type="submit">{t('connections.share_view')}</button>
        </form>
      ) : (
        <p class="muted">{t('connections.views_full', { max: MAX_CONNECTION_VIEWS })}</p>
      )}
    </section>
  );
};

const ConnectionsPage: FC<PageProps> = (p) => {
  const { t, n } = useI18n();
  const having = (status: ConnectionStatus) => p.connections.filter((row) => row.status === status);
  const active = having('active');
  const awaitingUs = having('awaiting_us');
  const awaitingThem = having('awaiting_them');
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.connections')}</h1>
          <span class="sub">{t('connections.sub', { connected: active.length, waiting: awaitingUs.length + awaitingThem.length })}</span>
        </div>
      </div>
      {p.error ? <p class="error" role="alert">{p.error}</p> : null}
      {p.notice ? <article class="notice">{p.notice}</article> : null}
      {p.offline ? <article class="notice">{t('connections.offline')}</article> : null}

      <section class="fed-section">
        <p class="eyebrow">{t('connections.this_library')}</p>
        {p.settings ? null : (
          <p class="muted">{t('connections.name_first')}</p>
        )}
        <form method="post" action="/connections/settings" class="inline-form">
          <input
            name="householdName"
            value={p.settings?.householdName ?? ''}
            placeholder={t('connections.name_placeholder')}
            maxlength={MAX_HOUSEHOLD_NAME}
            aria-label={t('connections.library_name')}
            required
          />
          <button type="submit">{t('members.save')}</button>
        </form>
        <p class="muted">
          <Fill
            text={t('connections.address_line')}
            with={{ address: <span class="mono break-anywhere">{p.settings?.baseUrl ?? p.origin}</span> }}
          />
          <br />
          <Fill text={t('connections.key_line')} with={{ fingerprint: <span class="mono">{p.identity.fingerprint}</span> }} />
        </p>
        {p.settings && p.settings.baseUrl !== p.origin ? (
          <p class="muted">{t('connections.other_address', { here: p.origin, address: p.settings.baseUrl })}</p>
        ) : null}
      </section>

      {p.settings ? (
        <section class="fed-section section-gap">
          <p class="eyebrow">{t('connections.invite_title')}</p>
          {p.minted ? (
            <article class="notice">
              <strong>{t('connections.invite_once')}</strong>
              <br />
              <code class="break-anywhere">{p.minted}</code>
              <br />
              <small class="muted">{t('connections.invite_note', { days: INVITE_TTL_DAYS })}</small>
            </article>
          ) : null}
          <form method="post" action="/connections/invites" class="inline-form">
            <button type="submit">{t('connections.invite_create')}</button>
          </form>
          {p.invites.length ? (
            <div class="data-table cards">
              <table>
                <thead>
                  <tr>
                    <th>{t('connections.invite_created')}</th>
                    <th>{t('connections.invite_expires')}</th>
                    <th>{t('connections.invite_state')}</th>
                    <th class="actions-cell"><span class="sr-only">{t('members.actions')}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {p.invites.map((invite) => {
                    const state = inviteState(invite);
                    return (
                      <tr>
                        <td class="date" data-label={t('connections.invite_created')}>
                          {ledgerDate(invite.createdAt)}
                        </td>
                        <td class="date" data-label={t('connections.invite_expires')}>
                          {ledgerDate(invite.expiresAt)}
                        </td>
                        <td data-label={t('connections.invite_state')}>{t(`connections.invite_${state}`)}</td>
                        <td class="actions-cell">
                          {/* an expired one can't be used either way; without this it stayed listed for good */}
                          {state !== 'used' ? (
                            <form method="post" action={`/connections/invites/${invite.id}/revoke`} class="inline">
                              <button class="btn" type="submit">
                                {t(state === 'unused' ? 'account.revoke' : 'shelf.remove')}
                              </button>
                            </form>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : null}
        </section>
      ) : null}

      {p.settings ? (
        <section class="fed-section section-gap">
          <p class="eyebrow">{t('connections.accept_title')}</p>
          <form method="post" action="/connections/redeem" class="inline-form">
            <input name="link" placeholder="https://…/connect#…" aria-label={t('connections.invite_link')} required />
            <button type="submit">{t('connections.connect')}</button>
          </form>
          <p class="muted">{t('connections.accept_note')}</p>
        </section>
      ) : null}

      <ConnectionTable
        title={t('connections.awaiting_us')}
        hint={t('connections.awaiting_us_hint')}
        rows={awaitingUs}
        since={(row) => row.createdAt}
        actions={(row) => (
          <>
            <form method="post" action={`/connections/${row.id}/confirm`} class="inline">
              <button type="submit">{t('connections.confirm')}</button>
            </form>
            <form method="post" action={`/connections/${row.id}/decline`} class="inline">
              <button class="btn-danger" type="submit">
                {t('connections.decline')}
              </button>
            </form>
          </>
        )}
      />
      <ConnectionTable
        title={t('connections.awaiting_them')}
        rows={awaitingThem}
        since={(row) => row.createdAt}
        actions={(row) => (
          <form method="post" action={`/connections/${row.id}/disconnect`} class="inline">
            <button class="btn" type="submit">
              {t('connections.cancel')}
            </button>
          </form>
        )}
      />
      <ConnectionTable
        title={t('connections.connected')}
        rows={active}
        since={(row) => row.confirmedAt ?? row.createdAt}
        actions={(row) => {
          const usage = p.storage.get(row.id);
          return (
            <>
              {usage && usage.entries > 0 ? (
                <small class="muted">
                  {n('connections.usage', usage.entries, { count: usage.entries.toLocaleString('en-US'), size: formatBytes(usage.bytes) })}
                </small>
              ) : null}
              <a class="btn" href={`/connections/${row.id}/feed`}>
                {t('nav.feed')}
              </a>
              <form
                method="post"
                action={`/connections/${row.id}/disconnect`}
                class="inline"
                data-confirm={t('connections.disconnect_confirm')}
              >
                <button class="btn-danger" type="submit">
                  {t('connections.disconnect')}
                </button>
              </form>
            </>
          );
        }}
      />
      {p.settings ? (
        <SharedViews
          views={p.views}
          libraries={p.libraries}
          progressToConnections={p.progressToConnections}
          namesToConnections={p.namesToConnections}
          goalsToConnections={p.goalsToConnections}
        />
      ) : null}
    </>
  );
};

async function render(c: Context<AppEnv>, flash: Flash = {}) {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  if (!identity) return c.notFound(); // the gate already checked; kept for the type
  const [settings, invites, rows, views, libraries, storage, site] = await Promise.all([
    getFederationSettings(c.env.DB),
    listInvites(c.env.DB),
    listConnections(c.env.DB),
    listConnectionViews(c.env.DB),
    listLibraries(c.env.DB),
    storageByConnection(c.env.DB),
    getSiteSettings(c.env.DB),
  ]);
  const counts = await Promise.all(views.map((v) => countItemsInView(c.env.DB, v)));
  return page(
    c,
    c.get('i18n').t('nav.connections'),
    <ConnectionsPage
      settings={settings}
      identity={identity}
      offline={federationOffline(c.env)}
      origin={new URL(c.req.url).origin}
      invites={invites.slice(0, 20)}
      connections={rows}
      views={views.map((v, i) => ({ ...v, itemCount: counts[i] ?? 0 }))}
      libraries={libraries}
      storage={storage}
      progressToConnections={site.progressToConnections}
      namesToConnections={site.namesToConnections}
      goalsToConnections={site.goalsToConnections}
      {...flash}
    />,
    libraries, // read after any write this request made: the sidebar's list too (§16 #68)
  );
}

/** Best-effort notice to a peer after we've already acted locally — sent after the response. */
function notifyPeer(c: Context<AppEnv>, identity: Identity, settings: FederationSettings, peer: Connection, type: InboxType) {
  if (federationOffline(c.env)) return; // a restored copy contacts nobody (§16 #92)
  c.executionCtx.waitUntil(
    postSigned(identity, settings.baseUrl, peer.baseUrl, '/federation/inbox', inboxMessage(type, settings.baseUrl)).then(
      () => undefined,
      () => undefined,
    ),
  );
}

connections.get('/connections', (c) => render(c));

connections.post('/connections/names-sharing', async (c) => {
  const body = await c.req.parseBody();
  // an unchecked checkbox sends nothing, so absence means off; the gate has already checked for an admin (§16 #45)
  await updateSiteSettings(c.env.DB, { namesToConnections: body['namesToConnections'] === 'on' });
  return c.redirect('/connections');
});

connections.post('/connections/goals-sharing', async (c) => {
  const body = await c.req.parseBody();
  // absence means off, as above; the gate has already checked for an admin. Takes effect only while names go out (§16 #49)
  await setGoalsToConnections(c.env.DB, body['goalsToConnections'] === 'on');
  return c.redirect('/connections');
});

connections.post('/connections/progress-sharing', async (c) => {
  const body = await c.req.parseBody();
  // an unchecked checkbox sends nothing, so absence means off; the gate has already checked for an admin
  await updateSiteSettings(c.env.DB, { progressToConnections: body['progressToConnections'] === 'on' });
  return c.redirect('/connections');
});

connections.post('/connections/settings', async (c) => {
  const body = await c.req.parseBody();
  const typed = String(body['householdName'] ?? '').trim();
  if (!isHouseholdName(typed)) {
    return render(c, { error: c.get('i18n').t('connections.error_name', { max: MAX_HOUSEHOLD_NAME }) });
  }
  // kept as a peer will keep it: the same cleaning every name from another instance gets
  const householdName = cleanHouseholdName(typed)!;
  const existing = await getFederationSettings(c.env.DB);
  // The address is part of this library's identity: it stays fixed once anyone is connected or waiting, and
  // while an unused invitation names it — changing it then would break every link already sent.
  const fixed =
    existing && ((await countConnections(c.env.DB)) > 0 || (await countOpenInvites(c.env.DB)) > 0);
  const baseUrl = fixed ? existing.baseUrl : normaliseBaseUrl(new URL(c.req.url).origin);
  if (!baseUrl) return render(c, { error: c.get('i18n').t('connections.error_https') });
  await saveFederationSettings(c.env.DB, { householdName, baseUrl });
  return c.redirect('/connections');
});

connections.post('/connections/invites', async (c) => {
  const settings = await getFederationSettings(c.env.DB);
  if (!settings) return render(c, { error: c.get('i18n').t('connections.error_name_invite') });
  const token = newInviteToken();
  await createInvite(c.env.DB, {
    tokenHash: await hashToken(token),
    createdBy: c.get('user').id,
    ttlDays: INVITE_TTL_DAYS,
  });
  // Rendered, not redirected: the link is shown this once and never stored.
  return render(c, { minted: inviteLink(settings.baseUrl, token) });
});

connections.post('/connections/invites/:id/revoke', async (c) => {
  await revokeInvite(c.env.DB, Number(c.req.param('id')));
  return c.redirect('/connections');
});

function redeemFailure({ t }: Translator, status: number, name: string, ourAddress: string): string {
  switch (status) {
    case 404:
      return t('connections.error_gone');
    case 409:
      return t('connections.error_conflict', { name });
    case 422:
      return t('connections.error_unconfirmed', { name, address: ourAddress });
    default:
      return t('connections.error_refused', { name, status });
  }
}

connections.post('/connections/redeem', async (c) => {
  const i18n = c.get('i18n');
  const { t } = i18n;
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  const settings = await getFederationSettings(c.env.DB);
  if (!identity || !settings) return render(c, { error: t('connections.error_name_connect') });
  const body = await c.req.parseBody();
  const invite = parseInviteLink(String(body['link'] ?? ''));
  if (!invite) {
    return render(c, { error: t('connections.error_not_link') });
  }
  if (invite.baseUrl === settings.baseUrl) {
    return render(c, { error: t('connections.error_own_link') });
  }
  if (await getConnectionByBaseUrl(c.env.DB, invite.baseUrl)) {
    return render(c, { error: t('connections.error_already') });
  }
  if ((await countConnections(c.env.DB)) >= MAX_ACTIVE_CONNECTIONS) {
    return render(c, { error: t('connections.error_limit', { max: MAX_ACTIVE_CONNECTIONS }) });
  }
  if (federationOffline(c.env)) return render(c, { error: t('connections.offline') }); // §16 #92

  const descriptor = await fetchDescriptor(invite.baseUrl);
  if (!descriptor) {
    return render(c, { error: t('connections.error_unreachable', { address: invite.baseUrl }) });
  }

  // Recorded before sending: their confirmation arrives signed with their key, so we must know it first.
  const pending = await createConnection(c.env.DB, {
    baseUrl: invite.baseUrl,
    householdName: descriptor.name,
    publicKey: JSON.stringify(descriptor.publicKey),
    status: 'awaiting_them',
  });
  const res = await postSigned(
    identity,
    settings.baseUrl,
    invite.baseUrl,
    '/federation/connect',
    connectRequest(settings.baseUrl, settings.householdName, identity.publicJwk, invite.token),
  );
  if (!res) {
    // No answer isn't a refusal: a slow reply may still have been recorded on their side, so keep ours.
    return render(c, {
      notice: t('connections.notice_no_answer', { name: descriptor.name }),
    });
  }
  if (res.status !== 202) {
    await deleteConnection(c.env.DB, pending.id);
    return render(c, { error: redeemFailure(i18n, res.status, descriptor.name, settings.baseUrl) });
  }
  return render(c, { notice: t('connections.notice_sent', { name: descriptor.name }) });
});

connections.post('/connections/:id/confirm', async (c) => {
  const { t } = c.get('i18n');
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  const settings = await getFederationSettings(c.env.DB);
  const row = await getConnection(c.env.DB, Number(c.req.param('id')));
  if (!identity || !settings || !row || row.status !== 'awaiting_us') return c.redirect('/connections');
  if (federationOffline(c.env)) return render(c, { error: t('connections.offline') }); // §16 #92
  const res = await postSigned(
    identity,
    settings.baseUrl,
    row.baseUrl,
    '/federation/inbox',
    inboxMessage('ConnectAccept', settings.baseUrl),
  );
  if (!res) {
    // Unknown outcome: the confirmation may have arrived. Confirming again is safe — they accept a repeat.
    return render(c, {
      error: t('connections.error_confirm_silent', { name: row.householdName }),
    });
  }
  if (res.status < 200 || res.status >= 300) {
    return render(c, { error: t('connections.error_confirm_refused', { name: row.householdName, status: res.status }) });
  }
  await activateConnection(c.env.DB, row.id);
  forgetPeer(row.baseUrl);
  return c.redirect('/connections');
});

connections.post('/connections/:id/decline', async (c) => {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  const settings = await getFederationSettings(c.env.DB);
  const row = await getConnection(c.env.DB, Number(c.req.param('id')));
  if (!row || row.status !== 'awaiting_us') return c.redirect('/connections');
  await deleteConnection(c.env.DB, row.id);
  forgetPeer(row.baseUrl);
  if (identity && settings) notifyPeer(c, identity, settings, row, 'ConnectDecline');
  return c.redirect('/connections');
});

// Also cancels a request we sent that they haven't confirmed yet.
connections.post('/connections/:id/disconnect', async (c) => {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  const settings = await getFederationSettings(c.env.DB);
  const row = await getConnection(c.env.DB, Number(c.req.param('id')));
  if (!row) return c.redirect('/connections');
  await deleteConnection(c.env.DB, row.id);
  forgetPeer(row.baseUrl);
  if (identity && settings) notifyPeer(c, identity, settings, row, 'Disconnect');
  return c.redirect('/connections');
});

// ---------- sharing views with connections (phase 2) ----------

connections.post('/connections/views', async (c) => {
  const { t } = c.get('i18n');
  if (!(await getFederationSettings(c.env.DB))) return render(c, { error: t('connections.error_name_share') });
  const body = await c.req.parseBody();
  const str = (k: string) => {
    const v = body[k];
    return typeof v === 'string' ? v.trim() : '';
  };
  const name = str('name');
  if (!name || name.length > MAX_VIEW_NAME) {
    return render(c, { error: t('connections.error_view_name', { max: MAX_VIEW_NAME }) });
  }
  let libraryId: number | null = null;
  if (str('libraryId')) {
    const lib = /^\d+$/.test(str('libraryId')) ? await getLibrary(c.env.DB, Number(str('libraryId'))) : null;
    if (!lib) return render(c, { error: t('connections.error_shelf_gone') });
    libraryId = lib.id;
  }
  if ((await countConnectionViews(c.env.DB)) >= MAX_CONNECTION_VIEWS) {
    return render(c, { error: t('connections.error_views_full', { max: MAX_CONNECTION_VIEWS }) });
  }
  await createConnectionView(c.env.DB, {
    name,
    libraryId,
    mediaType: (MEDIA_TYPES as readonly string[]).includes(str('mediaType')) ? (str('mediaType') as MediaType) : null,
    status: (ITEM_STATUSES as readonly string[]).includes(str('status')) ? (str('status') as ItemStatus) : null,
    owned: str('owned') === '1' ? true : str('owned') === '0' ? false : null,
  });
  clearSharedViewsCache();
  return c.redirect('/connections');
});

connections.post('/connections/views/:id/delete', async (c) => {
  await deleteConnectionView(c.env.DB, Number(c.req.param('id')));
  clearSharedViewsCache();
  return c.redirect('/connections');
});

// ---------- following a connection's views (phase 2) ----------

const INTERVAL_KEY = { 15: 'connections.pull_15', 60: 'connections.pull_60', 1440: 'connections.pull_1440' } as const satisfies Record<PullInterval, StringKey>;

/** "keep {days} days," — a field where the placeholder stands; the label's own gap spaces it, so no space is written. */
const Around: FC<{ text: string; children?: Child }> = ({ text, children }) => {
  const [before = '', after = ''] = text.split(/\{\w+\}/);
  return (
    <label>
      {before.trim()}
      {children}
      {after.trim()}
    </label>
  );
};

const SettingsFields: FC<{ interval: number; days: number; entries: number }> = ({ interval, days, entries }) => {
  const { t } = useI18n();
  return (
    <>
      <Around text={t('connections.pull_field')}>
        <select name="intervalMinutes" aria-label={t('connections.pull_label')}>
          {PULL_INTERVALS.map((m) => (
            <option value={String(m)} selected={m === interval}>
              {t(INTERVAL_KEY[m])}
            </option>
          ))}
        </select>
      </Around>
      <Around text={t('connections.keep_field')}>
        <input type="number" name="retentionDays" min="1" max={String(MAX_RETENTION_DAYS)} value={String(days)} aria-label={t('connections.keep_label')} />
      </Around>
      <Around text={t('connections.entries_field')}>
        <input
          type="number"
          name="maxEntries"
          min={String(MIN_MAX_ENTRIES)}
          max={String(MAX_STORED_ENTRIES_PER_CONNECTION)}
          value={String(entries)}
          aria-label={t('connections.entries_label')}
        />
      </Around>
    </>
  );
};

/**
 * What a subscription's last pull came to is stored as the sentence src/federation/feed.ts wrote; the ones it writes
 * are shown in the page's language, and any other as stored.
 */
const PULL_ERROR_KEY = new Map<string, StringKey>([
  [en['connections.pull_unreachable'], 'connections.pull_unreachable'],
  [en['connections.pull_refused'], 'connections.pull_refused'],
  [en['connections.pull_unreadable'], 'connections.pull_unreadable'],
  [en['connections.pull_failed'], 'connections.pull_failed'],
]);
const pullError = ({ t }: Translator, stored: string): string => {
  const key = PULL_ERROR_KEY.get(stored);
  return key ? t(key) : stored;
};

type FeedFlash = { error?: string; notice?: string };

const ConnectionFeedPage: FC<
  { connection: Connection; subscriptions: SubscriptionWithUsage[]; theirViews: SharedView[] | null } & FeedFlash
> = (p) => {
  const i18n = useI18n();
  const { t, n } = i18n;
  const used = p.subscriptions.reduce((sum, sub) => ({ entries: sum.entries + sub.entries, bytes: sum.bytes + sub.bytes }), {
    entries: 0,
    bytes: 0,
  });
  // A withdrawn view doesn't count as followed: a new view under that id can be followed again.
  const followed = new Set(p.subscriptions.filter((sub) => !sub.goneAt).map((sub) => sub.viewId));
  const base = `/connections/${p.connection.id}`;
  return (
    <>
      <div class="page-head">
        <div>
          <h1>{p.connection.householdName}</h1>
          <span class="sub">{n('connections.feed_sub', used.entries, { size: formatBytes(used.bytes).toUpperCase() })}</span>
        </div>
      </div>
      {p.error ? <p class="error" role="alert">{p.error}</p> : null}
      {p.notice ? <article class="notice">{p.notice}</article> : null}

      <section class="fed-section">
        <p class="eyebrow">{t('connections.following')}</p>
        {p.subscriptions.length === 0 ? (
          <p class="muted">{t('connections.following_none')}</p>
        ) : (
          <div class="data-table cards">
            <table>
              <thead>
                <tr>
                  <th>{t('connections.view')}</th>
                  <th>{t('connections.settings')}</th>
                  <th class="hide-sm">{t('connections.stored')}</th>
                  <th class="hide-sm">{t('connections.last_pulled')}</th>
                  <th class="actions-cell"><span class="sr-only">{t('members.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {p.subscriptions.map((sub) => (
                  <tr>
                    <td>
                      <strong>{sub.viewName}</strong>
                      {sub.goneAt ? (
                        <>
                          <br />
                          <span class="pill ghost">{t('connections.no_longer_shared')}</span>
                        </>
                      ) : null}
                      {sub.lastError ? <small class="muted pull-error">{pullError(i18n, sub.lastError)}</small> : null}
                    </td>
                    <td class="card-stack" data-label={t('connections.settings')}>
                      <form method="post" action={`${base}/subscriptions/${sub.id}`} class="sub-settings">
                        <SettingsFields interval={sub.intervalMinutes} days={sub.retentionDays} entries={sub.maxEntries} />
                        <button class="btn" type="submit">
                          {t('members.save')}
                        </button>
                      </form>
                    </td>
                    <td class="num hide-sm" data-label={t('connections.stored')}>
                      {sub.entries}
                      <br />
                      <small class="muted">{formatBytes(sub.bytes)}</small>
                    </td>
                    <td class="date hide-sm" data-label={t('connections.last_pulled')}>
                      {sub.lastPulledAt ? ledgerDateTime(sub.lastPulledAt) : t('connections.not_pulled')}
                    </td>
                    <td class="actions-cell">
                      <div class="inline-form">
                        <form method="post" action={`${base}/subscriptions/${sub.id}/purge`} class="inline">
                          <button class="btn-danger" type="submit">
                            {t('connections.purge')}
                          </button>
                        </form>
                        <form method="post" action={`${base}/subscriptions/${sub.id}/unfollow`} class="inline">
                          <button class="btn-danger" type="submit">
                            {t('connections.unfollow')}
                          </button>
                        </form>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p class="muted">{t('connections.limits_note', { max: MAX_STORED_ENTRIES_PER_CONNECTION.toLocaleString('en') })}</p>
      </section>

      <section class="fed-section">
        <p class="eyebrow">{t('connections.their_views')}</p>
        {p.theirViews === null ? (
          <article class="notice">{t('connections.their_views_unreachable', { name: p.connection.householdName })}</article>
        ) : p.theirViews.length === 0 ? (
          <p class="muted">{t('connections.their_views_none', { name: p.connection.householdName })}</p>
        ) : (
          <div class="data-table cards">
            <table>
              <thead>
                <tr>
                  <th>{t('connections.view')}</th>
                  <th>{t('overview.items')}</th>
                  <th class="hide-sm">{t('connections.a_month')}</th>
                  <th>{t('connections.follow')}</th>
                </tr>
              </thead>
              <tbody>
                {p.theirViews.map((v) => (
                  <tr>
                    <td>
                      <strong>{v.name}</strong>
                    </td>
                    <td class="num" data-label={t('overview.items')}>
                      {v.itemCount}
                    </td>
                    <td class="num hide-sm" data-label={t('connections.a_month')}>
                      {t('connections.month_entries', { count: perMonth(v.recent, 'activities') })}
                      <br />
                      <small class="muted">≈ {formatBytes(perMonth(v.recent, 'bytes'))}</small>
                    </td>
                    <td class="card-stack" data-label={t('connections.follow')}>
                      {followed.has(v.id) ? (
                        <span class="pill done">{t('connections.following')}</span>
                      ) : (
                        <form method="post" action={`${base}/subscriptions`} class="sub-settings">
                          <input type="hidden" name="viewId" value={String(v.id)} />
                          <SettingsFields
                            interval={DEFAULT_PULL_INTERVAL}
                            days={DEFAULT_RETENTION_DAYS}
                            entries={DEFAULT_MAX_ENTRIES}
                          />
                          <button type="submit">{t('connections.follow')}</button>
                          <small class="muted">
                            {t('connections.kept_estimate', {
                              size: formatBytes(estimateBytes(v.recent, DEFAULT_RETENTION_DAYS, DEFAULT_MAX_ENTRIES)),
                              days: DEFAULT_RETENTION_DAYS,
                              entries: DEFAULT_MAX_ENTRIES,
                            })}
                          </small>
                        </form>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      <p class="back-link">
        <a href="/connections">{t('connections.back')}</a>
      </p>
    </>
  );
};

type ActiveContext = { identity: Identity; settings: FederationSettings; row: Connection };

async function activeConnection(c: Context<AppEnv>): Promise<ActiveContext | null> {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  const settings = await getFederationSettings(c.env.DB);
  const row = await getConnection(c.env.DB, Number(c.req.param('id')));
  return identity && settings && row?.status === 'active' ? { identity, settings, row } : null;
}

/** `fetched` passes views already fetched in this request, so an error render doesn't fetch them twice. */
async function renderFeedSettings(c: Context<AppEnv>, ctx: ActiveContext, flash: FeedFlash = {}, fetched?: SharedView[] | null) {
  const [subscriptions, theirViews] = await Promise.all([
    listSubscriptions(c.env.DB, ctx.row.id),
    // their list is read live; a restored copy asks nobody (§16 #92) and the page shows them as out of reach
    fetched !== undefined ? fetched : federationOffline(c.env) ? null : fetchSharedViews(ctx.identity, ctx.settings, ctx.row),
  ]);
  return page(
    c,
    c.get('i18n').t('connections.feed_title', { name: ctx.row.householdName }),
    <ConnectionFeedPage connection={ctx.row} subscriptions={subscriptions} theirViews={theirViews} {...flash} />,
  );
}

const settingsError = ({ t }: Translator) =>
  t('connections.error_settings', { days: MAX_RETENTION_DAYS, min: MIN_MAX_ENTRIES, max: MAX_STORED_ENTRIES_PER_CONNECTION.toLocaleString('en') });

function parseSettings(body: Record<string, unknown>): SubscriptionSettings | null {
  const read = (k: string) => (typeof body[k] === 'string' && /^\d{1,6}$/.test(body[k] as string) ? Number(body[k]) : NaN);
  const intervalMinutes = read('intervalMinutes');
  const retentionDays = read('retentionDays');
  const maxEntries = read('maxEntries');
  if (!(PULL_INTERVALS as readonly number[]).includes(intervalMinutes)) return null;
  if (!(retentionDays >= 1 && retentionDays <= MAX_RETENTION_DAYS)) return null;
  if (!(maxEntries >= MIN_MAX_ENTRIES && maxEntries <= MAX_STORED_ENTRIES_PER_CONNECTION)) return null;
  return { intervalMinutes, retentionDays, maxEntries };
}

connections.get('/connections/:id/feed', async (c) => {
  const ctx = await activeConnection(c);
  return ctx ? renderFeedSettings(c, ctx) : c.redirect('/connections');
});

connections.post('/connections/:id/subscriptions', async (c) => {
  const ctx = await activeConnection(c);
  if (!ctx) return c.redirect('/connections');
  const body = await c.req.parseBody();
  const settings = parseSettings(body);
  const viewId = typeof body['viewId'] === 'string' && /^\d{1,15}$/.test(body['viewId']) ? Number(body['viewId']) : 0;
  if (!settings || !isId(viewId)) return renderFeedSettings(c, ctx, { error: settingsError(c.get('i18n')) });
  // Their current list, not the form's word for it: the view must still exist, and its name comes from them.
  const theirViews = federationOffline(c.env) ? null : await fetchSharedViews(ctx.identity, ctx.settings, ctx.row);
  if (!theirViews) {
    return renderFeedSettings(c, ctx, { error: c.get('i18n').t('connections.error_follow_unreachable', { name: ctx.row.householdName }) }, null);
  }
  const view = theirViews.find((v) => v.id === viewId);
  if (!view) return renderFeedSettings(c, ctx, { error: c.get('i18n').t('connections.error_view_gone') }, theirViews);
  const created = await createSubscription(c.env.DB, { connectionId: ctx.row.id, viewId, viewName: view.name, ...settings });
  if (!created) return renderFeedSettings(c, ctx, { error: c.get('i18n').t('connections.error_already_following') }, theirViews);
  return c.redirect(`/connections/${ctx.row.id}/feed`);
});

connections.post('/connections/:id/subscriptions/:sid', async (c) => {
  const ctx = await activeConnection(c);
  if (!ctx) return c.redirect('/connections');
  const sub = await getSubscription(c.env.DB, ctx.row.id, Number(c.req.param('sid')));
  if (!sub) return c.redirect(`/connections/${ctx.row.id}/feed`);
  const settings = parseSettings(await c.req.parseBody());
  if (!settings) return renderFeedSettings(c, ctx, { error: settingsError(c.get('i18n')) });
  await updateSubscription(c.env.DB, sub.id, settings);
  await applyLifecycle(c.env.DB, { ...sub, ...settings }); // tighter limits free the space now, not at the next pull
  return c.redirect(`/connections/${ctx.row.id}/feed`);
});

connections.post('/connections/:id/subscriptions/:sid/purge', async (c) => {
  const ctx = await activeConnection(c);
  if (!ctx) return c.redirect('/connections');
  const sub = await getSubscription(c.env.DB, ctx.row.id, Number(c.req.param('sid')));
  if (sub) {
    await purgeSubscription(c.env.DB, sub.id);
    await pruneOrphanThreads(c.env.DB);
  }
  return c.redirect(`/connections/${ctx.row.id}/feed`);
});

connections.post('/connections/:id/subscriptions/:sid/unfollow', async (c) => {
  const ctx = await activeConnection(c);
  if (!ctx) return c.redirect('/connections');
  const sub = await getSubscription(c.env.DB, ctx.row.id, Number(c.req.param('sid')));
  if (sub) {
    await deleteSubscription(c.env.DB, sub.id);
    await pruneOrphanThreads(c.env.DB);
  }
  return c.redirect(`/connections/${ctx.row.id}/feed`);
});

export default connections;
