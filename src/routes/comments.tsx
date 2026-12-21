// Comments on reviews between connected households (docs/proposals/connections.md §9): the section under a
// review on an item page, and the routes that write and delete comments. A thread is only ever between this
// household and one other — nothing in it is sent to, or shown to, anyone else.
import { Hono, type Context } from 'hono';
import type { Child, FC } from 'hono/jsx';
import {
  commentsOnOurItem,
  getComment,
  getConnection,
  getFederationSettings,
  holdsReviewEntry,
  postComment,
  sentToday,
  softDeleteComment,
  theyStartedThread,
  type ThreadComment,
} from '../db/federation';
import { getItem, outwardName } from '../db/queries';
import type { Comment, FederationSettings, Item } from '../db/schema';
import type { AppEnv } from '../env';
import { MAX_COMMENT_CHARS, MAX_SENT_PER_DAY } from '../federation/config';
import { isStamp, itemStamp } from '../federation/items';
import { loadIdentity, type Identity } from '../federation/keys';
import { commentCreate, commentDelete } from '../federation/messages';
import { pushQueued } from '../federation/outbox';
import { ledgerDate } from '../lib/dates';
import { Fill, useI18n } from '../views/i18n';

const comments = new Hono<AppEnv>();

type Enabled = { identity: Identity; settings: FederationSettings };

async function enabled(c: Context<AppEnv>): Promise<Enabled | null> {
  const identity = await loadIdentity(c.env.FEDERATION_PRIVATE_KEY);
  if (!identity) return null;
  const settings = await getFederationSettings(c.env.DB);
  return settings ? { identity, settings } : null;
}

/** A comment as either household's pages show it. Everything in it that came from another instance is escaped text. */
export const CommentView: FC<{
  comment: Pick<Comment, 'id' | 'fromUs' | 'authorName' | 'body' | 'createdAt'>;
  household: string;
  canDelete: boolean;
  back: string;
}> = ({ comment, household, canDelete, back }) => {
  const { t } = useI18n();
  return (
    <div class="comment">
      {/* a div, not a p: a form inside a p closes it early, leaving Delete on a line of its own */}
      <div class="comment-meta">
        <strong>{comment.authorName}</strong> · {comment.fromUs ? t('comments.this_library') : household} ·{' '}
        <span class="mono">{ledgerDate(comment.createdAt)}</span>
        {canDelete ? (
          <form method="post" action={`/comments/${comment.id}/delete`} class="inline">
            <input type="hidden" name="back" value={back} />
            <button type="submit" class="comment-delete">
              {t('item.delete')}
            </button>
          </form>
        ) : null}
      </div>
      <p class="prewrap">{comment.body}</p>
    </div>
  );
};

export const CommentForm: FC<{ action: string; fields: Record<string, string>; label: string }> = ({ action, fields, label }) => (
  <form method="post" action={action} class="comment-form">
    {Object.entries(fields).map(([name, value]) => (
      <input type="hidden" name={name} value={value} />
    ))}
    <textarea name="body" rows={2} maxlength={MAX_COMMENT_CHARS} required aria-label={label}></textarea>
    <button type="submit">{label}</button>
  </form>
);

/**
 * The threads on one of this household's items, for its item page — null unless connections are enabled and
 * someone has commented, so the page is unchanged otherwise. One thread per household.
 */
export async function itemComments(c: Context<AppEnv>, item: Item): Promise<Child | null> {
  if (!(await enabled(c))) return null;
  const rows = await commentsOnOurItem(c.env.DB, item.id);
  if (!rows.length) return null;
  const { t } = c.get('i18n');
  const threads = new Map<number, ThreadComment[]>();
  for (const row of rows) threads.set(row.connectionId, [...(threads.get(row.connectionId) ?? []), row]);
  const back = `/items/${item.id}#comments`;
  return (
    <div class="detail-section" id="comments">
      <p class="eyebrow">{t('comments.title')}</p>
      {[...threads.values()].map((thread) => {
        const first = thread[0]!;
        return (
          <div class="thread">
            <p class="thread-head">
              <Fill text={t('comments.with')} with={{ household: <strong>{first.householdName}</strong> }} />
            </p>
            {thread.map((comment) => (
              <CommentView comment={comment} household={first.householdName} canDelete={true} back={back} />
            ))}
            {first.connectionStatus === 'active' ? (
              <CommentForm action={`/items/${item.id}/comments`} fields={{ connectionId: String(first.connectionId) }} label={t('comments.reply')} />
            ) : null}
          </div>
        );
      })}
      <p class="muted">{t('comments.note')}</p>
    </div>
  );
}

const digits = (raw: unknown) => (typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null);
const commentText = (raw: unknown) => (typeof raw === 'string' ? raw.replace(/\r\n?/g, '\n').trim() : '');
const safeBack = (raw: unknown) => (typeof raw === 'string' && /^\/(items\/\d{1,15}|feed)(#[\w-]*)?$/.test(raw) ? raw : '/feed');

/** A reply on one of our reviews, into a thread the other household started. */
comments.post('/items/:id/comments', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const item = await getItem(c.env.DB, Number(c.req.param('id')));
  if (!item) return c.notFound();
  const back = `/items/${item.id}#comments`;
  const form = await c.req.parseBody();
  const text = commentText(form['body']);
  const connectionId = digits(form['connectionId']);
  const connection = connectionId ? await getConnection(c.env.DB, connectionId) : null;
  if (!connection || connection.status !== 'active' || !text || text.length > MAX_COMMENT_CHARS) return c.redirect(back);
  if (!(await theyStartedThread(c.env.DB, connection.id, item.id))) return c.redirect(back);
  if ((await sentToday(c.env.DB, connection.id)) >= MAX_SENT_PER_DAY) return c.redirect(back);

  const user = c.get('user');
  const message = commentCreate(
    ctx.settings.baseUrl,
    { owner: ctx.settings.baseUrl, item: item.id, stamp: await itemStamp(item) },
    // a display name while names are on for connections, else "A member" — never the username (§16 #45)
    await outwardName(c.env.DB, user.id),
    text,
  );
  // stored and queued together, so a failure can't leave it here unsent, nor a second Send store it twice
  await postComment(
    c.env.DB,
    {
      activityId: message.id,
      connectionId: connection.id,
      ourItemId: item.id,
      fromUs: true,
      authorName: user.username, // inside, as everywhere in the app; the connection gets message.author
      authorId: user.id,
      body: text,
      createdAt: message.published,
    },
    message,
  );
  pushQueued(c, ctx.identity, ctx.settings, connection, message);
  return c.redirect(back);
});

/** A comment on a connection's review, from its card on the Feed — only for a review this household follows. */
comments.post('/feed/comments', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const form = await c.req.parseBody();
  const text = commentText(form['body']);
  const connectionId = digits(form['connectionId']);
  const itemId = digits(form['itemId']);
  const stamp = isStamp(form['stamp']) ? form['stamp'] : null;
  const connection = connectionId ? await getConnection(c.env.DB, connectionId) : null;
  const back = `/feed#thread-${connectionId ?? 0}-${itemId ?? 0}`;
  if (!connection || connection.status !== 'active' || !itemId || !stamp || !text || text.length > MAX_COMMENT_CHARS) {
    return c.redirect(back);
  }
  if (!(await holdsReviewEntry(c.env.DB, connection.id, itemId, stamp))) return c.redirect(back);
  if ((await sentToday(c.env.DB, connection.id)) >= MAX_SENT_PER_DAY) return c.redirect(back);

  const user = c.get('user');
  // a display name while names are on for connections, else "A member" — never the username (§16 #45)
  const message = commentCreate(ctx.settings.baseUrl, { owner: connection.baseUrl, item: itemId, stamp }, await outwardName(c.env.DB, user.id), text);
  await postComment(
    c.env.DB,
    {
      activityId: message.id,
      connectionId: connection.id,
      theirItemId: itemId,
      theirItemStamp: stamp,
      fromUs: true,
      authorName: user.username, // inside, as everywhere in the app; the connection gets message.author
      authorId: user.id,
      body: text,
      createdAt: message.published,
    },
    message,
  );
  pushQueued(c, ctx.identity, ctx.settings, connection, message);
  return c.redirect(back);
});

/** Ours to delete: anything this household wrote, and anything in a thread on its own review. */
comments.post('/comments/:id/delete', async (c) => {
  const ctx = await enabled(c);
  if (!ctx) return c.notFound();
  const back = safeBack((await c.req.parseBody())['back']);
  const comment = await getComment(c.env.DB, Number(c.req.param('id')));
  if (!comment || comment.deletedAt || (!comment.fromUs && comment.ourItemId === null)) return c.redirect(back);
  const connection = await getConnection(c.env.DB, comment.connectionId);
  if (connection?.status === 'active') {
    // cleared and queued together: never gone here but still showing there
    const message = commentDelete(ctx.settings.baseUrl, comment.activityId);
    await softDeleteComment(c.env.DB, comment.id, { connectionId: connection.id, message });
    pushQueued(c, ctx.identity, ctx.settings, connection, message);
  } else {
    await softDeleteComment(c.env.DB, comment.id);
  }
  return c.redirect(back);
});

export default comments;
