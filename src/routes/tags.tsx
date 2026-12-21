import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import { listItems, listTagShares, listTagsWithCounts, shelfFlags } from '../db/queries';
import type { Share } from '../db/schema';
import type { AppEnv } from '../env';
import { ItemGrid, Pagination, shareScopeLabel } from '../views/components';
import { useI18n } from '../views/i18n';
import { page } from '../views/layout';
import { MAX_SHARE_NAME } from '../lib/limits';

const tags = new Hono<AppEnv>();

tags.get('/tags', async (c) => {
  const all = await listTagsWithCounts(c.env.DB);
  const { t, n } = c.get('i18n');
  return page(
    c,
    t('nav.tags'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.tags')}</h1>
          <span class="sub">{n('tags.sub', all.length)}</span>
        </div>
      </div>
      {all.length ? (
        <p class="tag-cloud">
          {all.map((tag) => (
            <a href={`/tags/${encodeURIComponent(tag.name)}`} class="tag">
              {tag.name} · {tag.n}
            </a>
          ))}
        </p>
      ) : (
        <p class="muted">{t('tags.none')}</p>
      )}
    </>,
  );
});

/** Admin-only: the public links for a tag — everything carrying it, on any shelf — to publish, rotate or remove. */
const TagLinks: FC<{ tag: string; links: Share[]; origin: string }> = ({ tag, links, origin }) => {
  const i18n = useI18n();
  const { t } = i18n;
  return (
    <section class="section-break">
      <p class="eyebrow">{t('tags.links')}</p>
      {links.map((v) => (
        <div class="share-row">
          <span>
            <strong>{v.name}</strong> <small class="muted">{shareScopeLabel(v, null, i18n)}</small>
            <br />
            <a href={`${origin}/share/${v.token}`} class="mono break-anywhere">
              {origin}/share/{v.token}
            </a>
          </span>
          <form method="post" action={`/shares/${v.id}`} class="inline-form">
            <input type="hidden" name="tag" value={tag} />
            <button name="action" value="rotate" class="btn">
              {t('shelf.rotate')}
            </button>
            <button name="action" value="delete" class="btn-danger">
              {t('shelf.remove')}
            </button>
          </form>
        </div>
      ))}
      <form method="post" action="/shares" class="inline-form">
        <input type="hidden" name="tag" value={tag} />
        <input name="name" class="share-name" placeholder={t('shelf.link_name_placeholder')} aria-label={t('shelf.link_name')} maxlength={MAX_SHARE_NAME} required />
        <select name="sort" aria-label={t('tags.order')}>
          <option value="title">{t('tags.by_title')}</option>
          <option value="completed">{t('tags.by_finished')}</option>
          <option value="rating">{t('tags.by_rating')}</option>
          <option value="added">{t('tags.by_added')}</option>
        </select>
        <button type="submit">{t('tags.publish')}</button>
      </form>
      <small class="muted">
        {t('tags.links_note', { tag })} {t('shelf.share_whitelist')}
      </small>
    </section>
  );
};

// Paged like a shelf: a tag can carry hundreds of items, and both the loan lookup (D1 caps bound
// parameters at 100) and the render budget are sized for one page, not a whole tag.
tags.get('/tags/:name', async (c) => {
  const name = c.req.param('name'); // already decoded by Hono — decoding again threw on a tag like "100% cotton"
  const tag = name.toLowerCase();
  const admin = c.get('user').role === 'admin';
  const pageNum = Number.parseInt(c.req.query('page') ?? '1', 10) || 1;
  const [{ items, total, page: current, pages }, links] = await Promise.all([
    listItems(c.env.DB, null, { tag, sort: 'title', page: pageNum }),
    admin ? listTagShares(c.env.DB, tag) : Promise.resolve([]),
  ]);
  const { t, n } = c.get('i18n');
  const { onLoan: onLoanIds, wanted: wantedIds } = await shelfFlags(c.env.DB, items.map((i) => i.id));
  return page(
    c,
    t('tags.title_for', { name }),
    <>
      <div class="page-head">
        <div>
          <h1>{name}</h1>
          <span class="sub">{n('tags.items', total)}</span>
        </div>
      </div>
      {items.length ? <ItemGrid items={items} onLoanIds={onLoanIds} wantedIds={wantedIds} /> : <p class="muted">{t('tags.no_items')}</p>}
      <Pagination page={current} pages={pages} makeHref={(p) => `/tags/${encodeURIComponent(name)}?page=${p}`} />
      {admin && (total || links.length) ? (
        <TagLinks tag={tag} links={links} origin={new URL(c.req.url).origin} />
      ) : null}
    </>,
  );
});

export default tags;
