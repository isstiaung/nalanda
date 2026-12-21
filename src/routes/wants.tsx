// Want lists (ARCH.md §16 #53): each member's own list of what they want to read — or, for a record or a game, want —
// visible to the household inside the app, and publishable by an admin as a gift list (a want-list share).
import { Hono } from 'hono';
import { getUserById, listItems, listPeople, listWantShares, wantListExtras } from '../db/queries';
import type { AppEnv } from '../env';
import { giftListStamp } from '../lib/auth';
import { BuyLinks, Cover, NotOwnedPill, Pagination } from '../views/components';
import { Fill, mediaLabel } from '../views/i18n';
import { page } from '../views/layout';
import { ledgerDate } from '../lib/dates';

const wants = new Hono<AppEnv>();

wants.get('/wants', async (c) => {
  const user = c.get('user');
  const admin = user.role === 'admin';
  const people = await listPeople(c.env.DB);
  const raw = c.req.query('member') ?? '';
  const asked = /^\d{1,15}$/.test(raw) ? Number(raw) : user.id;
  const member = people.find((p) => p.id === asked) ?? people.find((p) => p.id === user.id)!;
  const mine = member.id === user.id;
  const pageNum = Number.parseInt(c.req.query('page') ?? '1', 10) || 1;

  const [list, shares, account] = await Promise.all([
    listItems(c.env.DB, null, { wantedBy: member.id, sort: 'wanted', page: pageNum }),
    admin ? listWantShares(c.env.DB, member.id) : Promise.resolve([]),
    // the account the publish form names, as a stamp — ids are reused (§16 #56); only admins publish
    admin ? getUserById(c.env.DB, member.id) : Promise.resolve(null),
  ]);
  const stamp = account && c.env.SESSION_SECRET ? await giftListStamp(c.env.SESSION_SECRET, account) : '';
  const { since, links } = await wantListExtras(
    c.env.DB,
    member.id,
    list.items.map((i) => i.id),
  );
  const origin = new URL(c.req.url).origin;
  const here = (p: number) => `/wants?${new URLSearchParams({ ...(mine ? {} : { member: String(member.id) }), page: String(p) })}`;

  const i18n = c.get('i18n');
  const { t, n } = i18n;
  const title = mine ? t('wants.yours') : t('share.someones_want_list', { name: member.username });

  return page(
    c,
    title,
    <>
      <div class="page-head">
        <div>
          <h1>{title}</h1>
          <span class="sub">{n('wants.sub', list.total)}</span>
        </div>
        {people.length > 1 ? (
          <form method="get" action="/wants" class="inline-form">
            <select name="member" aria-label={t('wants.whose')}>
              {people.map((p) => (
                <option value={String(p.id)} selected={p.id === member.id}>
                  {p.id === user.id ? t('picker.you', { name: p.username }) : p.username}
                </option>
              ))}
            </select>
            <button type="submit" class="btn">
              {t('picker.show')}
            </button>
          </form>
        ) : null}
      </div>

      {list.items.length ? (
        <ol class="want-list">
          {list.items.map((item) => (
            <li class="want-card">
              <a href={`/items/${item.id}`} class="want-cover" tabindex={-1} aria-hidden="true">
                <Cover coverKey={item.coverKey} title={item.title} mediaType={item.mediaType} />
              </a>
              <div class="want-body">
                <a href={`/items/${item.id}`} class="want-title">
                  {item.title}
                </a>
                {item.creators ? <small class="want-creators">{item.creators}</small> : null}
                <span class="mline">
                  <small class="muted">{mediaLabel(i18n, item.mediaType)}</small>
                  {item.copies === 0 ? <NotOwnedPill /> : null}
                  {since.get(item.id) ? <small class="mono muted">{t('now.since', { date: ledgerDate(since.get(item.id)!) })}</small> : null}
                </span>
                <BuyLinks links={links.get(item.id) ?? []} />
                {mine ? (
                  <form method="post" action={`/items/${item.id}/want`} class="inline">
                    <input type="hidden" name="want" value="0" />
                    <input type="hidden" name="back" value="wants" />
                    <button type="submit" class="progress-delete">
                      {t('wants.take_off')}
                    </button>
                  </form>
                ) : null}
              </div>
            </li>
          ))}
        </ol>
      ) : (
        <p class="muted">
          {mine ? (
            <Fill
              text={t('wants.empty')}
              with={{
                wantToRead: <strong>{t('wants.want_to_read')}</strong>,
                want: <strong>{t('wants.want')}</strong>,
                add: <a href="/add">{t('nav.add')}</a>,
              }}
            />
          ) : (
            t('wants.empty_theirs', { name: member.username })
          )}
        </p>
      )}
      <Pagination page={list.page} pages={list.pages} makeHref={here} />

      {admin ? (
        <section class="gift-lists" id="gift-lists">
          <p class="eyebrow">{t('wants.gift_lists')}</p>
          {shares.length ? (
            <div class="data-table cards">
              <table>
                <tbody>
                  {shares.map((v) => (
                    <tr>
                      <td>
                        <a href={`${origin}/share/${v.token}`} class="mono break-anywhere">
                          {origin}/share/{v.token}
                        </a>
                      </td>
                      <td class="actions-cell">
                        <form method="post" action={`/shares/${v.id}`} class="inline-form">
                          <input type="hidden" name="wantUserId" value={String(member.id)} />
                          <button
                            name="action"
                            value="rotate"
                            class="btn"
                            data-confirm={t('wants.rotate_confirm')}
                          >
                            {t('shelf.rotate')}
                          </button>
                          <button name="action" value="delete" class="btn-danger" data-confirm={t('wants.remove_confirm')}>
                            {t('shelf.remove')}
                          </button>
                        </form>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          <form method="post" action="/shares" class="inline-form">
            <input type="hidden" name="wantUserId" value={String(member.id)} />
            {/* users.id can be reused once a member is removed: the publish names which account it meant, too */}
            <input type="hidden" name="wantStamp" value={stamp} />
            <button type="submit">{t(shares.length ? 'wants.publish_another' : 'wants.publish')}</button>
          </form>
          <p class="muted">
            <Fill
              text={t('wants.gift_note')}
              with={{
                whereToBuy: <strong>{t('share.where_to_buy')}</strong>,
                aWantList: t('share.want_list'),
                sharedLinks: <a href="/shares#names-on-shares">{t('nav.shares')}</a>,
              }}
            />
          </p>
        </section>
      ) : null}
    </>,
  );
});

export default wants;
