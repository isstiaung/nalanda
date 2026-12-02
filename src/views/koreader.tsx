// KOReader progress sync as the member sees it (ARCH.md §16 #116): the Account page's panel — what KOReader is, the
// devices, the three things to type into one (shown once, on the response that made the device), and the books a
// device has reported, each to be linked once to a book of the library — and the page that picks that book.
import type { KosyncDevice, KosyncDocument } from '../db/queries';
import type { Item } from '../db/schema';
import { ledgerDate } from '../lib/dates';
import { MAX_KOSYNC_DEVICE_NAME, MAX_KOSYNC_DEVICES } from '../lib/kosync';
import { invalid } from './components';
import { Fill, useI18n } from './i18n';

/** A device just made: its name, and what to type into KOReader — the password this once, never kept. */
export type FreshKoreader = { name: string; server: string; username: string; password: string };

export type KoreaderPanelProps = {
  server: string;
  devices: KosyncDevice[];
  documents: KosyncDocument[];
  dismissed: number;
  fresh?: FreshKoreader | null;
  error?: string;
  notice?: string;
};

const percentOf = (fraction: number): number => Math.round(Math.min(1, Math.max(0, fraction)) * 100);
const dayOf = (unixSeconds: number): string => ledgerDate(new Date(unixSeconds * 1000).toISOString());

/** What tells one reported file from another, since KOReader sends no title: how far, on what, since when. */
const docWords = (d: KosyncDocument) => ({ percent: percentOf(d.percentage), device: d.device, first: ledgerDate(d.firstSeenAt), last: dayOf(d.syncedAt) });

export const KoreaderPanel = ({ server, devices, documents, dismissed, fresh, error, notice }: KoreaderPanelProps) => {
  const { t, n } = useI18n();
  return (
    <article class="panel form-card account-card" id="koreader">
      <p class="eyebrow">{t('koreader.title')}</p>
      <p>{t('koreader.intro')}</p>
      <p class="muted">{t('koreader.intro_more')}</p>
      {fresh ? (
        <div class="notice token-fresh koreader-fresh">
          <p>
            <Fill text={t('koreader.fresh')} with={{ name: <strong>{fresh.name}</strong> }} />
          </p>
          <dl class="props">
            <dt>{t('koreader.server')}</dt>
            <dd>
              <code class="mono break-anywhere token-secret">{fresh.server}</code>
            </dd>
            <dt>{t('koreader.username')}</dt>
            <dd>
              <code class="mono break-anywhere token-secret">{fresh.username}</code>
            </dd>
            <dt>{t('koreader.password')}</dt>
            <dd>
              <code class="mono break-anywhere token-secret">{fresh.password}</code>
            </dd>
          </dl>
          <ol class="koreader-steps">
            <li>{t('koreader.step_open')}</li>
            <li>{t('koreader.step_server')}</li>
            <li>{t('koreader.step_login')}</li>
          </ol>
          <p class="muted">{t('koreader.fresh_after')}</p>
        </div>
      ) : (
        <p class="muted">
          <Fill text={t('koreader.how')} with={{ server: <code class="mono break-anywhere">{server}</code> }} />
        </p>
      )}
      {notice ? <p class="notice">{notice}</p> : null}
      {error ? (
        <p class="error" role="alert" id="koreader-error">
          {error}
        </p>
      ) : null}
      {devices.length ? (
        <ul class="token-list">
          {devices.map((d) => (
            <li>
              <span>
                <strong>{d.name}</strong>
                <br />
                <small class="muted">
                  <Fill text={t('koreader.device_line')} with={{ username: <span class="mono">{d.username}</span>, added: <span class="mono">{ledgerDate(d.createdAt)}</span> }} />
                  {' · '}
                  {d.lastSeenAt ? t('koreader.device_synced', { date: ledgerDate(d.lastSeenAt) }) : t('koreader.device_never')}
                </small>
              </span>
              <form method="post" action={`/account/koreader/${d.id}/revoke`} class="inline-form">
                <button type="submit" class="btn-danger" aria-label={t('koreader.revoke_label', { name: d.name })}>
                  {t('account.revoke')}
                </button>
              </form>
            </li>
          ))}
        </ul>
      ) : (
        <p class="muted">{t('koreader.devices_none')}</p>
      )}
      {devices.length < MAX_KOSYNC_DEVICES ? (
        <form method="post" action="/account/koreader#koreader" class="inline-form">
          <label>
            {t('koreader.name_label')}&nbsp;
            <input name="name" placeholder={t('koreader.name_placeholder')} required maxlength={MAX_KOSYNC_DEVICE_NAME} autocomplete="off" {...invalid(error, 'koreader-error')} />
          </label>
          <button type="submit">{t('koreader.add')}</button>
        </form>
      ) : (
        <p class="muted">{t('koreader.full', { max: MAX_KOSYNC_DEVICES })}</p>
      )}
      <p class="muted form-note">{t('koreader.note')}</p>

      <h2 class="eyebrow koreader-books" id="koreader-books">
        {t('koreader.books')}
      </h2>
      <p class="muted">{t('koreader.books_note')}</p>
      {documents.length ? (
        <ul class="token-list koreader-documents">
          {documents.map((d) => {
            const words = docWords(d);
            return (
              <li>
                <span>
                  {d.itemId ? (
                    <strong>
                      <Fill text={t('koreader.doc_linked')} with={{ title: <a href={`/items/${d.itemId}`}>{d.title}</a> }} />
                    </strong>
                  ) : (
                    <strong>{t('koreader.doc_unlinked', words)}</strong>
                  )}
                  <br />
                  <small class="muted">{t('koreader.doc_line', words)}</small>
                  {d.itemId && !d.length ? (
                    <>
                      <br />
                      <small>{t('koreader.doc_no_length')}</small>
                    </>
                  ) : null}
                </span>
                {d.itemId ? (
                  <form method="post" action={`/account/koreader/documents/${d.id}/unlink`} class="inline-form">
                    <button type="submit" class="btn" aria-label={t('koreader.unlink_label', { title: d.title ?? '' })}>
                      {t('koreader.unlink')}
                    </button>
                  </form>
                ) : (
                  <span class="inline-form">
                    <a class="btn" href={`/account/koreader/documents/${d.id}`} aria-label={t('koreader.choose_label', words)}>
                      {t('koreader.choose')}
                    </a>
                    <form method="post" action={`/account/koreader/documents/${d.id}/dismiss`} class="inline-form">
                      <button type="submit" class="btn" aria-label={t('koreader.dismiss_label', words)}>
                        {t('koreader.dismiss')}
                      </button>
                    </form>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p class="muted">{t('koreader.books_none')}</p>
      )}
      {dismissed ? (
        <form method="post" action="/account/koreader/documents/restore" class="switch-form">
          <p class="muted">{n('koreader.dismissed', dismissed)}</p>
          <button type="submit" class="btn">
            {t('koreader.restore')}
          </button>
        </form>
      ) : null}
    </article>
  );
};

/** "Which book is this?": the reported file, described; a search of the library's books; a button on each to link it. */
export const KoreaderLinkPage = ({ doc, q, books }: { doc: KosyncDocument; q: string; books: Item[] }) => {
  const { t, n } = useI18n();
  return (
    <>
      <div class="page-head">
        <h1>{t('koreader.link_title')}</h1>
      </div>
      <article class="panel form-card account-card">
        <p>{t('koreader.link_intro', docWords(doc))}</p>
        <form method="get" action={`/account/koreader/documents/${doc.id}`} role="search" class="inline-form">
          <label>
            {t('koreader.search_label')}&nbsp;
            <input type="search" name="q" value={q} required maxlength={200} />
          </label>
          <button type="submit">{t('koreader.search')}</button>
        </form>
        {q ? (
          books.length ? (
            <ul class="token-list koreader-results">
              {books.map((b) => (
                <li>
                  <span>
                    <strong>{b.title}</strong>
                    {b.creators ? <> · {b.creators}</> : null}
                    <br />
                    <small class="muted mono">{b.length ? n('koreader.pages', b.length) : t('koreader.no_pages')}</small>
                  </span>
                  <form method="post" action={`/account/koreader/documents/${doc.id}/link`} class="inline-form">
                    <input type="hidden" name="item" value={String(b.id)} />
                    <button type="submit" aria-label={t('koreader.link_label', { title: b.title })}>
                      {t('koreader.link')}
                    </button>
                  </form>
                </li>
              ))}
            </ul>
          ) : (
            <p class="muted koreader-none">
              {t('koreader.results_none', { q })}
            </p>
          )
        ) : null}
        <p>
          <a href="/account#koreader">{t('koreader.back')}</a>
        </p>
      </article>
    </>
  );
};
