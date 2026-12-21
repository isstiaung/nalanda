// Notifications (ARCH.md §16 #36): what happened with connections that someone here should know about — a
// household asking to connect, a request to borrow, a comment. In-app only, read per person.
//
// Household names and titles come from other instances and render only as escaped text (CLAUDE.md), and
// every link is built by this instance when the event is recorded.
import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { listNotifications, notificationsWatermark, seeNotifications } from '../db/federation';
import type { Notification } from '../db/schema';
import type { AppEnv } from '../env';
import { loadIdentity } from '../federation/keys';
import type { StringKey } from '../i18n';
import { Fill, useI18n } from '../views/i18n';
import { page, ShownPost, shownAnswer } from '../views/layout';
import { ledgerDateTime } from '../lib/dates';

const notificationsRoutes = new Hono<AppEnv>();

const SHOWN = 100;

/** One sentence per kind; `untitled` is the one for a notification with no title to name. */
const SENTENCE: Record<Notification['kind'], { text: StringKey; untitled?: StringKey }> = {
  connection_request: { text: 'notifications.connection_request' },
  connection_accepted: { text: 'notifications.connection_accepted' },
  connection_declined: { text: 'notifications.connection_declined' },
  connection_withdrawn: { text: 'notifications.connection_withdrawn' },
  disconnected: { text: 'notifications.disconnected' },
  borrow_request: { text: 'notifications.borrow_request' },
  borrow_withdrawn: { text: 'notifications.borrow_withdrawn' },
  borrow_accepted: { text: 'notifications.borrow_accepted' },
  borrow_declined: { text: 'notifications.borrow_declined' },
  returned: { text: 'notifications.returned' },
  comment: { text: 'notifications.comment', untitled: 'notifications.comment_review' },
  recommendation: { text: 'notifications.recommendation', untitled: 'notifications.recommendation_something' },
};

/** Who is always a household; the title is a book's, when there is one. */
const Sentence: FC<{ n: Notification }> = ({ n }) => {
  const { t } = useI18n();
  const sentence = SENTENCE[n.kind];
  if (!sentence) return null; // a kind a later version recorded, before a rollback to this one
  const household = <strong>{n.householdName}</strong>;
  const title = n.subject ? <em>{n.subject}</em> : t('notifications.a_book');
  return <Fill text={t((!n.subject && sentence.untitled) || sentence.text)} with={{ household, title }} />;
};

notificationsRoutes.get('/notifications', async (c) => {
  // Every notification is about a connection, so there are none without them.
  if (!(await loadIdentity(c.env.FEDERATION_PRIVATE_KEY))) return c.notFound();
  const user = c.get('user');
  const { t } = c.get('i18n');
  const [{ readUpTo, stale }, list] = await Promise.all([
    notificationsWatermark(c.env.DB, user.id),
    listNotifications(c.env.DB, user.id, SHOWN),
  ]);
  // This GET writes nothing (§16 #120). When something here is unread the page carries a form naming the newest one
  // it shows — not "now": one that lands while this page renders stays unread — and public/shown.js posts it once
  // the page has been looked at; the six-month prune rides on that POST. With nothing unread but something past its
  // six months, the same form carries the mark as it stands — the POST moves nothing then, and prunes.
  const newest = list[0] && list[0].id > readUpTo ? list[0].id : null;

  return page(
    c,
    t('nav.notifications'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.notifications')}</h1>
          <span class="sub">{t('notifications.sub')}</span>
        </div>
      </div>
      {list.length ? (
        <ol class="notifications">
          {list.map((n) => (
            <li class={n.id > readUpTo ? 'unread' : undefined}>
              <a href={n.href}>
                {/* the dot is colour alone; this says it */}
                {n.id > readUpTo ? <span class="sr-only">{t('notifications.new')}</span> : null}
                <Sentence n={n} />
              </a>
              <span class="mono muted">{ledgerDateTime(n.at)}</span>
            </li>
          ))}
        </ol>
      ) : (
        <p class="muted">{t('notifications.empty')}</p>
      )}
      <p class="muted">{t('notifications.note')}</p>
      {newest !== null ? (
        <ShownPost
          action="/notifications/seen"
          fields={{ upTo: newest }}
          button={t('notifications.mark_read')}
          note={t('notifications.mark_read_note')}
        />
      ) : stale ? (
        <ShownPost
          action="/notifications/seen"
          fields={{ upTo: readUpTo }}
          button={t('notifications.clear_old')}
          note={t('notifications.clear_old_note')}
        />
      ) : null}
    </>,
  );
});

/**
 * The Notifications page, once shown, says so (§16 #120): seen up to the newest one it was rendered with, and the
 * old ones pruned — one D1 batch, which also answers the unread counts for the badges. A POST, so the Origin check
 * covers it; it moves only the asker's own mark, and never past the newest notification there is.
 */
notificationsRoutes.post('/notifications/seen', async (c) => {
  if (!(await loadIdentity(c.env.FEDERATION_PRIVATE_KEY))) return c.notFound();
  const body = await c.req.parseBody();
  const upTo = typeof body['upTo'] === 'string' && /^\d{1,15}$/.test(body['upTo']) ? Number(body['upTo']) : null;
  if (upTo === null) return c.text('upTo must be a notification’s id', 400);
  return shownAnswer(c, await seeNotifications(c.env.DB, c.get('user').id, upTo), '/notifications');
});

export default notificationsRoutes;
