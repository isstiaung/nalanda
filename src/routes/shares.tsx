// Everything published to the open web, on one page. Share links are the only
// way data leaves this app, so "what is public right now" deserves a screen of
// its own rather than a <details> tucked inside each shelf's settings.
import { Hono } from 'hono';
import {
  countMatchingItemsMany,
  createShare,
  deleteShare,
  getLibrary,
  getSiteSettings,
  getUserById,
  listLibraries,
  listPeople,
  listShares,
  rotateShare,
  updateSiteSettings,
} from '../db/queries';
import { ITEM_STATUSES, MEDIA_TYPES, type ItemStatus, type MediaType } from '../db/schema';
import type { AppEnv } from '../env';
import { giftListStamp } from '../lib/auth';
import { isWantListShare, newShareToken, shareFilters } from '../lib/share';
import { shareScopeLabel } from '../views/components';
import { Fill } from '../views/i18n';
import { page } from '../views/layout';
import { ledgerDate } from '../lib/dates';
import type { SiteSettings } from '../db/queries';
import { MAX_SHARE_NAME, MAX_TAG, textProblem } from '../lib/limits';

/**
 * The switches Shared links saves, by the name its form posts as `setting`: each form holds one checkbox, named as the
 * setting's key. Every one is about what a share link publishes; all but names start off (§16 #34, #45, #113).
 */
const SHARE_SWITCHES = {
  progress: 'progressOnShares',
  names: 'namesOnShares',
  reviews: 'reviewsOnShares',
  now: 'nowOnShares',
  year: 'yearOnShares',
  goals: 'goalsOnShares',
} as const satisfies Record<string, keyof SiteSettings>;

/** What a share link's QR image shows until /qr.js draws it: a blank palm-leaf square, nothing fetched. */
export const QR_BLANK = "data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1' height='1'%3E%3Crect width='1' height='1' fill='%23f6f2e7'/%3E%3C/svg%3E";

const shares = new Hono<AppEnv>();

shares.get('/shares', async (c) => {
  const user = c.get('user');
  const i18n = c.get('i18n');
  const { t, n } = i18n;
  if (user.role !== 'admin') return c.text(t('shares.admins_only'), 403);

  const [views, libraries, settings] = await Promise.all([listShares(c.env.DB), listLibraries(c.env.DB), getSiteSettings(c.env.DB)]);
  const shelfName = new Map(libraries.map((l) => [l.id, l.name]));
  // whose want list a gift list is — usernames, on this admin-only page inside the app, never on the public one; asked
  // for only when there is a gift list to name
  const people = views.some(isWantListShare) ? await listPeople(c.env.DB) : [];
  const username = new Map(people.map((p) => [p.id, p.username]));
  const origin = new URL(c.req.url).origin;

  // One count per link — the same filters the public page applies, so the number is exactly how many items
  // that URL exposes — all in one batched D1 call, however many links there are.
  const counts = await countMatchingItemsMany(
    c.env.DB,
    views.map((v) => ({ libraryId: v.libraryId, filters: shareFilters(v) })),
  );
  const exposed = views.reduce((sum, _v, i) => sum + (counts[i] ?? 0), 0);

  return page(
    c,
    t('nav.shares'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.shares')}</h1>
          <span class="sub">
            {/* a sum of each link's count: an item two links show is counted twice */}
            {n('shares.links', views.length)} · {n(views.length > 1 ? 'shares.public_per_link' : 'shares.public', exposed)}
          </span>
        </div>
      </div>

      {views.length === 0 ? (
        <p class="muted">
          <Fill
            text={t('shares.empty')}
            with={{
              current_view: <strong>{t('shelf.publish')}</strong>,
              this_tag: <strong>{t('shares.publish_tag')}</strong>,
              want_list: <a href="/wants">{t('shares.want_list_word')}</a>,
              gift_list: <strong>{t('shares.publish_gift_list')}</strong>,
            }}
          />
        </p>
      ) : (
        <>
          <div class="data-table cards">
            <table>
              <thead>
                <tr>
                  <th>{t('shares.link')}</th>
                  <th class="hide-sm">{t('column.shelf')}</th>
                  <th>{t('connections.scope')}</th>
                  <th class="num">{t('overview.items')}</th>
                  <th class="hide-sm">{t('shares.published')}</th>
                  <th><span class="sr-only">{t('members.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {views.map((v, i) => (
                  <tr>
                    <td>
                      <strong>{v.name}</strong>
                      <br />
                      <a href={`${origin}/share/${v.token}`} class="mono break-anywhere">
                        {origin}/share/{v.token}
                      </a>
                      {/* its QR code (§16 #85), drawn by /qr.js from the address above — nothing else is published */}
                      <div class="share-qr">
                        <img data-qr={`${origin}/share/${v.token}`} alt={t('shares.qr_alt', { name: v.name })} width="512" height="512" src={QR_BLANK} />
                        <button type="button" data-qr-download={`nalanda-${v.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'share'}.png`} class="btn" hidden>
                          {t('shares.download_png')}
                        </button>
                      </div>
                    </td>
                    <td class="hide-sm" data-label={t('column.shelf')}>
                      {v.wantUserId !== null ? (
                        <a href={`/wants?member=${v.wantUserId}`}>{t('nav.wants')}</a>
                      ) : v.libraryId === null ? (
                        <span class="muted">{t('connections.all_shelves')}</span>
                      ) : (
                        <a href={`/libraries/${v.libraryId}`}>{shelfName.get(v.libraryId) ?? '—'}</a>
                      )}
                    </td>
                    <td data-label={t('connections.scope')}>
                      <span class="pill">{shareScopeLabel(v, v.wantUserId !== null ? username.get(v.wantUserId) : undefined, i18n)}</span>
                    </td>
                    <td class="num" data-label={t('overview.items')}>
                      {counts[i] ?? 0}
                    </td>
                    <td class="date hide-sm" data-label={t('shares.published')}>
                      {ledgerDate(v.createdAt)}
                    </td>
                    <td class="actions-cell">
                      {/* data-confirm on each button, not on the form: two buttons in one form, each with its own warning */}
                      <form method="post" action={`/shares/${v.id}`} class="inline-form">
                        <button
                          name="action"
                          value="rotate"
                          class="btn"
                          data-confirm={t('shares.rotate_confirm', { name: v.name })}
                        >
                          {t('shelf.rotate')}
                        </button>
                        <button
                          name="action"
                          value="delete"
                          class="btn-danger"
                          data-confirm={t('shares.remove_confirm', { name: v.name })}
                        >
                          {t('shelf.remove')}
                        </button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p class="muted">{t('shares.note')}</p>
        </>
      )}

      <section class="settings-section">
        <p class="eyebrow">{t('shares.progress_title')}</p>
        <form method="post" action="/shares/settings" class="switch-form">
          <input type="hidden" name="setting" value="progress" />
          <label>
            <input type="checkbox" name="progressOnShares" value="on" checked={settings.progressOnShares} /> {t('shares.progress_label')}
          </label>
          <p class="muted">
            <Fill
              text={t('shares.progress_note')}
              with={{
                in_progress: <em>{t('status.in_progress')}</em>,
              }}
            />
          </p>
          <button type="submit">{t('members.save')}</button>
        </form>
      </section>

      <section class="settings-section" id="names-on-shares">
        <p class="eyebrow">{t('shares.names_title')}</p>
        <form method="post" action="/shares/settings" class="switch-form">
          <input type="hidden" name="setting" value="names" />
          <label>
            <input type="checkbox" name="namesOnShares" value="on" checked={settings.namesOnShares} /> {t('shares.names_label')}
          </label>
          <p class="muted">
            <Fill
              text={t('shares.names_note')}
              with={{
                display_name: <strong>{t('members.display_name_word')}</strong>,
                members: <a href="/settings/users">{t('nav.members')}</a>,
              }}
            />
          </p>
          <button type="submit">{t('members.save')}</button>
        </form>
      </section>
      <section class="settings-section" id="reviews-on-shares">
        <p class="eyebrow">{t('shares.reviews_title')}</p>
        <form method="post" action="/shares/settings" class="switch-form">
          <input type="hidden" name="setting" value="reviews" />
          <label>
            <input type="checkbox" name="reviewsOnShares" value="on" checked={settings.reviewsOnShares} /> {t('shares.reviews_label')}
          </label>
          <p class="muted">
            <Fill
              text={t('shares.reviews_note')}
              with={{
                the_day: <strong>{t('shares.reviews_day')}</strong>,
              }}
            />
          </p>
          <button type="submit">{t('members.save')}</button>
        </form>
      </section>
      <section class="settings-section" id="now-on-shares">
        <p class="eyebrow">{t('shares.now_title')}</p>
        <form method="post" action="/shares/settings" class="switch-form">
          <input type="hidden" name="setting" value="now" />
          <label>
            <input type="checkbox" name="nowOnShares" value="on" checked={settings.nowOnShares} /> {t('shares.now_label')}
          </label>
          <p class="muted">
            <Fill
              text={t('shares.now_note')}
              with={{
                someone_reading: <strong>{t('shares.now_someone')}</strong>,
              }}
            />
          </p>
          <button type="submit">{t('members.save')}</button>
        </form>
      </section>
      <section class="settings-section" id="year-on-shares">
        <p class="eyebrow">{t('shares.year_title')}</p>
        <form method="post" action="/shares/settings" class="switch-form">
          <input type="hidden" name="setting" value="year" />
          <label>
            <input type="checkbox" name="yearOnShares" value="on" checked={settings.yearOnShares} /> {t('shares.year_label')}
          </label>
          <p class="muted">
            <Fill
              text={t('shares.year_note')}
              with={{
                link_only: <strong>{t('shares.year_link_only')}</strong>,
                by_month: <strong>{t('shares.year_by_month')}</strong>,
              }}
            />
          </p>
          <button type="submit">{t('members.save')}</button>
        </form>
        <form method="post" action="/shares/settings" class={settings.namesOnShares ? 'switch-form' : 'switch-form switch-off'} id="goals-on-shares">
          <input type="hidden" name="setting" value="goals" />
          <label>
            <input type="checkbox" name="goalsOnShares" value="on" checked={settings.goalsOnShares} disabled={!settings.namesOnShares} /> {t('shares.goals_label')}
          </label>
          <p class="muted">
            {settings.namesOnShares ? null : (
              <>
                <Fill text={t('shares.goals_needs_names')} with={{ only: <strong>{t('shares.goals_needs_names_only')}</strong> }} />{' '}
              </>
            )}
            <Fill
              text={t('shares.goals_note')}
              with={{
                display_name: <strong>{t('members.display_name_word')}</strong>,
                not_limited: <strong>{t('shares.goals_not_limited')}</strong>,
              }}
            />
          </p>
          <button type="submit" disabled={!settings.namesOnShares}>
            {t('members.save')}
          </button>
        </form>
      </section>
      <script src="/vendor/qrcode.js" defer></script>
      <script src="/qr.js" defer></script>
    </>,
    libraries, // the sidebar's list too (§16 #68)
  );
});

shares.post('/shares/settings', async (c) => {
  if (c.get('user').role !== 'admin') return c.text(c.get('i18n').t('shares.admins_only'), 403);
  const body = await c.req.parseBody();
  // an unchecked checkbox sends nothing at all, so absence means off — for the setting its form names, and only that;
  // a form naming none of them is the progress form, as it was before there were others
  const named = String(body['setting'] ?? '');
  const key = Object.hasOwn(SHARE_SWITCHES, named) ? SHARE_SWITCHES[named as keyof typeof SHARE_SWITCHES] : SHARE_SWITCHES.progress;
  await updateSiteSettings(c.env.DB, { [key]: body[key] === 'on' });
  return c.redirect('/shares'); // a successful POST also clears this isolate's share-page cache (index.ts)
});

shares.post('/shares', async (c) => {
  const { t } = c.get('i18n');
  if (c.get('user').role !== 'admin') return c.text(c.get('i18n').t('shares.admins_only'), 403);
  const body = await c.req.parseBody();
  const str = (k: string) => {
    const v = body[k];
    return typeof v === 'string' ? v.trim() : '';
  };
  // A gift list (§16 #53): one member's want list as it stands, published from their want-list page. It captures
  // nothing but the member — no shelf, no filters, no sort but title — and has no name of its own to show: its public
  // title is worked out when served, with a display name only while names are on for share pages.
  if (str('wantUserId')) {
    const raw = str('wantUserId');
    const member = /^\d{1,15}$/.test(raw) ? await getUserById(c.env.DB, Number(raw)) : null;
    // A user id is reused once the newest member is removed (§16 #56), so a form left open from before could name
    // someone else: it carries a stamp of the account it was made for, which must still be this one's.
    const stamp = member && c.env.SESSION_SECRET ? await giftListStamp(c.env.SESSION_SECRET, member) : null;
    if (!member || !stamp || stamp !== str('wantStamp')) return c.text(t('shares.error_no_member'), 400);
    await createShare(c.env.DB, { token: newShareToken(), name: 'Want list', libraryId: null, wantUserId: member.id, sort: 'title' });
    return c.redirect(`/wants?member=${member.id}`);
  }
  // Published from a shelf (its current filters) or from a tag's page (everything carrying the tag, on any
  // shelf). Tags are stored lowercase.
  const tag = str('tag').toLowerCase();
  const libraryId = Number.parseInt(str('libraryId'), 10);
  const lib = Number.isInteger(libraryId) ? await getLibrary(c.env.DB, libraryId) : null;
  if (!lib && !tag) return c.text(t('shares.error_no_shelf'), 400);
  const name = str('name') || lib?.name || tag;
  // the link's name is the public page's title, and the tag one a tag could be (§16 #123): refused over its length,
  // as a shelf's name is, never cut
  const long = textProblem('name', 'name', name, MAX_SHARE_NAME) ?? textProblem('tag', 'tag', tag, MAX_TAG);
  if (long) {
    const sizes = { length: long.length.toLocaleString('en-US'), max: long.max.toLocaleString('en-US') };
    return c.text(t(long.field === 'tag' ? 'shares.error_tag_long' : 'shares.error_name_long', sizes), 400);
  }
  await createShare(c.env.DB, {
    token: newShareToken(),
    name,
    libraryId: lib?.id ?? null,
    tag: tag || null,
    mediaType: (MEDIA_TYPES as readonly string[]).includes(str('mediaType')) ? (str('mediaType') as MediaType) : null,
    status: (ITEM_STATUSES as readonly string[]).includes(str('status')) ? (str('status') as ItemStatus) : null,
    owned: str('owned') === '1' ? true : str('owned') === '0' ? false : null,
    sort:
      str('sort') === 'added' || str('sort') === 'author' || str('sort') === 'rating' || str('sort') === 'completed'
        ? (str('sort') as 'added' | 'author' | 'rating' | 'completed')
        : 'title',
  });
  return c.redirect(lib ? `/libraries/${lib.id}` : `/tags/${encodeURIComponent(tag)}`);
});

shares.post('/shares/:id', async (c) => {
  if (c.get('user').role !== 'admin') return c.text(c.get('i18n').t('shares.admins_only'), 403);
  const id = Number(c.req.param('id'));
  const body = await c.req.parseBody();
  const action = String(body['action'] ?? '');
  if (action === 'rotate') await rotateShare(c.env.DB, id, newShareToken());
  else if (action === 'delete') await deleteShare(c.env.DB, id);
  // Posted from a shelf's settings panel, a tag's page, a want list, or /shares with none of them in hand.
  const back = Number.parseInt(String(body['libraryId'] ?? ''), 10);
  const backTag = typeof body['tag'] === 'string' ? body['tag'] : '';
  const backWant = Number.parseInt(String(body['wantUserId'] ?? ''), 10);
  if (Number.isInteger(back)) return c.redirect(`/libraries/${back}`);
  if (Number.isInteger(backWant)) return c.redirect(`/wants?member=${backWant}`);
  return c.redirect(backTag ? `/tags/${encodeURIComponent(backTag)}` : '/shares');
});

export default shares;
