// The trash (ARCH.md §16 #74): what was deleted in the last 30 days, to restore or let go. Admin-only, like deleting
// in bulk and the other pages that undo what members did.
import { Hono } from 'hono';
import { discardTrash, getTrash, listLibraries, listMembersWithKeys, listTrash, memberKeys, purgeTrash, restoreFromTrash, TRASH_DAYS, type TrashRow } from '../db/queries';
import type { AppEnv } from '../env';
import { deleteCover } from '../lib/covers';
import { ledgerDateTime } from '../lib/dates';
import { MEDIA_TYPES } from '../db/schema';
import { MediaGlyph } from '../views/components';
import { Fill, mediaLabel, useI18n } from '../views/i18n';
import { page } from '../views/layout';

const trash = new Hono<AppEnv>();

trash.use('/trash/*', async (c, next) => {
  if (c.get('user').role !== 'admin') return c.text('Only an admin can see the trash or restore from it.', 403);
  return next();
});
trash.use('/trash', async (c, next) => {
  if (c.get('user').role !== 'admin') return c.text('Only an admin can see the trash or restore from it.', 403);
  return next();
});

trash.get('/trash', async (c) => {
  // A GET writes nothing (§16 #120): what is past its time is simply not listed (listTrash), and is purged — its
  // cover's object with it — by the next delete anywhere, or by either button below. The free tier has no cron.
  const [rows, shelves, people] = await Promise.all([listTrash(c.env.DB), listLibraries(c.env.DB), listMembersWithKeys(c.env.DB)]);
  const shelfName = new Map(shelves.map((l) => [l.id, l.name]));
  // who deleted it, only while that id still has the key it had (§16 #56): a member given the id since is not named
  const personName = (r: TrashRow) => people.find((p) => p.id === r.deletedBy && p.sessionKey === r.deletedByKey)?.username ?? null;
  const restored = c.req.query('restored');
  const gone = c.req.query('gone') === '1';
  const refusedId = /^\d{1,15}$/.test(c.req.query('noshelf') ?? '') ? Number(c.req.query('noshelf')) : null;
  const refused = refusedId === null ? null : await getTrash(c.env.DB, refusedId);
  const { t, n } = c.get('i18n');
  return page(
    c,
    t('trash.title'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('trash.title')}</h1>
          <span class="sub">{n('trash.sub', rows.length, { days: TRASH_DAYS })}</span>
        </div>
      </div>
      {restored ? (
        <p class="notice">
          <Fill text={t('trash.restored')} with={{ openIt: <a href={`/items/${restored}`}>{t('trash.open_it')}</a> }} />
        </p>
      ) : null}
      {gone ? <p class="notice">{t('trash.gone')}</p> : null}
      {c.req.query('expired') === '1' ? (
        <p class="error" role="alert">
          {t('trash.expired', { days: TRASH_DAYS })}
        </p>
      ) : null}
      {refused ? (
        <p class="error" role="alert">
          {refused.libraryName
            ? t('trash.no_shelf_named', { title: refused.title, shelf: refused.libraryName })
            : t('trash.no_shelf', { title: refused.title })}
        </p>
      ) : null}
      <p class="muted">{t('trash.intro', { days: TRASH_DAYS })}</p>
      {rows.length ? (
        <table class="data-table trash-table">
          <thead>
            <tr>
              <th scope="col">{t('trash.item')}</th>
              <th scope="col" class="hide-sm">
                {t('trash.shelf')}
              </th>
              <th scope="col" class="hide-sm">
                {t('trash.deleted')}
              </th>
              <th scope="col">
                <span class="sr-only">{t('trash.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <TrashLine row={r} shelf={shelfName.get(r.libraryId ?? -1) ?? r.libraryName} by={personName(r)} />
            ))}
          </tbody>
        </table>
      ) : (
        <p class="muted">{t('trash.empty')}</p>
      )}
    </>,
  );
});

const TrashLine = ({ row, shelf, by }: { row: TrashRow; shelf: string | null; by: string | null }) => {
  const i18n = useI18n();
  const { t } = i18n;
  return (
    <tr>
      <td data-label={t('trash.item')}>
        <MediaGlyph type={row.mediaType} /> <strong>{row.title}</strong>
        {row.creators ? <small class="muted"> · {row.creators}</small> : null}
        <small class="muted"> · {(MEDIA_TYPES as readonly string[]).includes(row.mediaType) ? mediaLabel(i18n, row.mediaType) : row.mediaType}</small>
      </td>
      <td data-label={t('trash.shelf')} class="hide-sm">
        {shelf ?? <span class="muted">{t('trash.shelf_removed')}</span>}
      </td>
      <td data-label={t('trash.deleted')} class="hide-sm">
        <span class="mono">{ledgerDateTime(row.deletedAt)}</span>
        {by ? <small class="muted"> {t('trash.by', { name: by })}</small> : null}
      </td>
      <td class="actions-cell">
        <form method="post" action={`/trash/${row.id}/restore`} class="inline">
          <button type="submit" class="btn">
            {t('trash.restore')}
          </button>
        </form>{' '}
        <form method="post" action={`/trash/${row.id}/discard`} class="inline" data-confirm={t('trash.discard_confirm', { title: row.title })}>
          <button type="submit" class="btn-danger">
            {t('trash.discard')}
          </button>
        </form>
      </td>
    </tr>
  );
};

const idOf = (raw: string) => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

trash.post('/trash/:id/restore', async (c) => {
  const id = idOf(c.req.param('id'));
  if (id === null) return c.notFound();
  const outcome = await restoreFromTrash(c.env.DB, id, memberKeys(await listMembersWithKeys(c.env.DB)));
  // …and what is past its time goes, its covers with it, as a visit to the page once saw to (§16 #120). After the
  // restore's own batch, and never able to fail the request (§16 #39): a sweep that fails is the next one's to do.
  try {
    const expired = await purgeTrash(c.env.DB);
    if (expired.length) c.executionCtx.waitUntil(Promise.all(expired.map((k) => deleteCover(c.env.COVERS, k))));
  } catch (err) {
    console.error('trash purge failed', err);
  }
  if ('refused' in outcome) {
    if (outcome.refused === 'gone') return c.notFound();
    return c.redirect(outcome.refused === 'expired' ? '/trash?expired=1' : `/trash?noshelf=${id}`);
  }
  return c.redirect(`/trash?restored=${outcome.id}`);
});

trash.post('/trash/:id/discard', async (c) => {
  const id = idOf(c.req.param('id'));
  if (id === null) return c.notFound();
  // the row, and every row past its thirty days with it, in one batch: their covers' objects go after the response
  const covers = await discardTrash(c.env.DB, id);
  if (covers.length) c.executionCtx.waitUntil(Promise.all(covers.map((k) => deleteCover(c.env.COVERS, k))));
  return c.redirect('/trash?gone=1');
});

export default trash;
