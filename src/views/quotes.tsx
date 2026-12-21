// Quotes and highlights on an item's page (ARCH.md §16 #77): the household's, each under its writer, editable by them
// or an admin, with a "share" checkbox per quote — off by default — and a form to add one.
import type { FC } from 'hono/jsx';
import type { QuoteEntry } from '../db/queries';
import { ledgerDate } from '../lib/dates';
import type { Person, Viewer } from './components';
import { useI18n } from './i18n';

export const QuotesSection: FC<{ itemId: number; quotes: QuoteEntry[]; viewer: Viewer; people: Person[]; error?: string }> = ({
  itemId,
  quotes,
  viewer,
  people,
  error,
}) => {
  const { t } = useI18n();
  const nameOf = (id: number | null) => people.find((p) => p.id === id)?.username ?? t('now.former_member');
  const base = `/items/${itemId}/quotes`;
  return (
    <div class="detail-section" id="quotes">
      <p class="eyebrow">{t('quotes.section')}</p>
      {error ? (
        <p class="error" role="alert" id="quote-error">
          {error}
        </p>
      ) : null}
      {quotes.length ? (
        <ol class="quotes">
          {quotes.map((q) => {
            const mine = q.userId === viewer.id;
            const editable = viewer.admin || mine;
            return (
              <li class={q.shared ? 'quote shared' : 'quote'}>
                <blockquote class="quote-text prewrap">{q.text}</blockquote>
                <p class="quote-by">
                  <span class={mine ? 'reviewer reviewer-self' : 'reviewer'}>
                    {mine ? (
                      <>
                        {t('now.you')} <span class="muted">· {nameOf(q.userId)}</span>
                      </>
                    ) : (
                      nameOf(q.userId)
                    )}
                  </span>
                  {q.page ? <span class="mono muted">{q.page}</span> : null}
                  <span class="mono muted">{ledgerDate(q.at)}</span>
                  {q.source === 'kindle' ? <span class="pill ghost">Kindle</span> : null}
                  {q.shared ? <span class="pill">{t('visibility.shared')}</span> : null}
                </p>
                {q.note ? <p class="quote-note prewrap">{q.note}</p> : null}
                {editable ? (
                  <details class="read-edit">
                    <summary>{t('item.edit')}</summary>
                    <form method="post" action={`${base}/${q.id}`} class="quote-form">
                      <textarea name="text" rows={3} aria-label={t('quotes.quote')} required>
                        {q.text}
                      </textarea>
                      <input name="where" value={q.page ?? ''} placeholder={t('quotes.where')} aria-label={t('quotes.where')} class="mono" />
                      <textarea name="note" rows={2} aria-label={t('quotes.note')} placeholder={t('quotes.note_optional')}>
                        {q.note ?? ''}
                      </textarea>
                      <label class="inline-check">
                        <input type="checkbox" name="shared" value="1" checked={q.shared} /> {t('members.fields_on_shares')}
                      </label>
                      <button type="submit">{t('members.save')}</button>
                    </form>
                    <form method="post" action={`${base}/${q.id}/delete`} class="inline-form" data-confirm={mine ? t('quotes.delete_yours') : t('quotes.delete_theirs', { name: nameOf(q.userId) })}>
                      <button type="submit" class="btn-danger">
                        {t('item.delete')}
                      </button>
                    </form>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : null}
      <details class="read-edit quote-add" open={!!error}>
        <summary>{t('quotes.add_one')}</summary>
        <form method="post" action={base} class="quote-form">
          <textarea name="text" rows={3} aria-label={t('quotes.quote')} placeholder={t('quotes.placeholder')} required></textarea>
          <input name="where" placeholder={t('quotes.where')} aria-label={t('quotes.where')} class="mono" />
          <textarea name="note" rows={2} aria-label={t('quotes.note')} placeholder={t('quotes.note_optional')}></textarea>
          <label class="inline-check">
            <input type="checkbox" name="shared" value="1" /> {t('members.fields_on_shares')}
          </label>
          <button type="submit">{t('quotes.add')}</button>
        </form>
        <p class="muted form-note">{t('quotes.add_note', { showOnShares: t('members.fields_on_shares') })}</p>
      </details>
    </div>
  );
};
