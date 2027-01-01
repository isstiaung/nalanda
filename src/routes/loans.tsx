import { Hono } from 'hono';
import type { FC } from 'hono/jsx';
import {
  ACTIVE_LOANS_SHOWN,
  activeLoans,
  activeLoansForItem,
  borrowIfNotOwned,
  getItem,
  lendIfFree,
  loanCounts,
  loanHistory,
  returnBorrow,
  returnLoan,
} from '../db/queries';
import type { AppEnv } from '../env';
import { formatCount } from '../lib/money';
import { isIsoDate } from '../lib/reads';
import { formatName } from '../views/components';
import { page, todayOf } from '../views/layout';
import { formatsOf } from '../lib/formats';
import { loanRequestsSection } from './borrowing';
import { MAX_LOAN_CONTACT, MAX_LOAN_NAME, MAX_LOAN_NOTE, textProblem, type TooLong } from '../lib/limits';
import type { StringKey, Translator } from '../i18n';

const loans = new Hono<AppEnv>();

/**
 * A borrower's contact as it was typed: an email address or a phone number opens the device's own mail or dialler
 * (§16 #137), anything else stays text. Decided by the whole value's shape, so a note that merely holds an @, a date
 * or a short number is text.
 */
const Contact: FC<{ value: string }> = ({ value }) => {
  const v = value.trim();
  if (/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(v)) return <a href={`mailto:${v}`}>{value}</a>;
  // a number to ring: digits with spaces, hyphens or brackets between them, never dots (an address on a network) or
  // a date's shape; with a + any length a country allows, without one the ten or more a full number has
  const digits = v.replace(/\D/g, '');
  const dialable = /^\+?[\d\s()-]+$/.test(v) && !/^\d{4}-\d{2}-\d{2}$/.test(v) && (v.startsWith('+') ? digits.length >= 8 : digits.length >= 10) && digits.length <= 15;
  if (dialable) return <a href={`tel:${v.startsWith('+') ? '+' : ''}${digits}`}>{value}</a>;
  return <>{value}</>;
};

/** How many returned loans the History table lists, newest first. */
const HISTORY_SHOWN = 100;

/** The fields of the two forms as the refusal of an over-long one names them (tooLongSentence() in the reader's language). */
const FIELD_NAME: Record<string, StringKey> = {
  borrower: 'loans.field_borrower',
  lender: 'loans.field_lender',
  contact: 'loans.field_contact',
  note: 'loans.field_note',
};
const tooLong = ({ t }: Translator, p: TooLong): string =>
  t('loans.too_long', { field: t(FIELD_NAME[p.field]!), length: p.length.toLocaleString('en-US'), max: p.max.toLocaleString('en-US') });

loans.get('/loans', async (c) => {
  const today = todayOf(c);
  const { t } = c.get('i18n');
  // the open loans counted in SQL — the table lists the newest ACTIVE_LOANS_SHOWN, which past that is not the count —
  // and one past the history page, so its count can say when there are more returns than the table lists
  const [active, past, counts] = await Promise.all([activeLoans(c.env.DB), loanHistory(c.env.DB, HISTORY_SHOWN + 1), loanCounts(c.env.DB, today)]);
  const history = past.slice(0, HISTORY_SHOWN);
  const returned = past.length > HISTORY_SHOWN ? `${HISTORY_SHOWN}+` : String(history.length);
  const requests = await loanRequestsSection(c); // null unless connections are enabled and someone asked

  return page(
    c,
    t('nav.loans'),
    <>
      <div class="page-head">
        <div>
          <h1>{t('nav.loans')}</h1>
          <span class="sub">
            {t('loans.sub', { out: formatCount(counts.open), returned })}
          </span>
        </div>
      </div>

      {requests}

      <section>
        <p class="eyebrow">{counts.open > active.length ? t('loans.out_now_newest', { count: ACTIVE_LOANS_SHOWN }) : t('loans.out_now')}</p>
        {active.length ? (
          <div class="data-table cards">
            <table>
              <thead>
                <tr>
                  <th>{t('trash.item')}</th>
                  <th>{t('item.borrower')}</th>
                  <th class="hide-sm">{t('loans.since')}</th>
                  <th>{t('item.due')}</th>
                  <th class="actions-cell"><span class="sr-only">{t('trash.actions')}</span></th>
                </tr>
              </thead>
              <tbody>
                {active.map((l) => {
                  const overdue = !!(l.dueOn && l.dueOn < today);
                  return (
                    <tr>
                      <td>
                        <a href={`/items/${l.itemId}`}>
                          <strong>{l.itemTitle}</strong>
                        </a>
                      </td>
                      <td data-label={t('item.borrower')}>
                        {l.borrower}
                        {l.edition ? <small class="muted"> · {formatName(c.get('i18n'), l.edition).toLowerCase()}</small> : null}
                        {l.contact ? (
                          <small class="muted">
                            {' · '}
                            <Contact value={l.contact} />
                          </small>
                        ) : null}
                      </td>
                      <td class="date hide-sm" data-label={t('loans.since')}>
                        {l.loanedOn}
                      </td>
                      <td class="date due-cell" data-label={t('item.due')}>
                        {/* the date stays when it's passed: how overdue matters as much as that it is */}
                        <span>{l.dueOn ?? '—'}</span>
                        {overdue ? (
                          <>
                            {' '}
                            <span class="pill overdue">{t('pill.overdue')}</span>
                          </>
                        ) : null}
                      </td>
                      <td class="actions-cell">
                        <form method="post" action={`/loans/${l.id}/return`}>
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
          <p class="muted">{t('loans.empty')}</p>
        )}
      </section>

      <section>
        <p class="eyebrow">{past.length > HISTORY_SHOWN ? t('loans.history_latest', { count: HISTORY_SHOWN }) : t('loans.history')}</p>
        {history.length ? (
          <div class="data-table">
            <table>
              <thead>
                <tr>
                  <th>{t('trash.item')}</th>
                  <th>{t('item.borrower')}</th>
                  <th class="hide-sm">{t('loans.lent')}</th>
                  <th>{t('loans.returned')}</th>
                </tr>
              </thead>
              <tbody>
                {history.map((l) => (
                  <tr>
                    <td>
                      <a href={`/items/${l.itemId}`}>{l.itemTitle}</a>
                    </td>
                    <td>{l.borrower}</td>
                    <td class="date hide-sm">{l.loanedOn}</td>
                    <td class="date">{l.returnedOn}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p class="muted">{t('loans.history_empty')}</p>
        )}
      </section>
    </>,
  );
});

loans.post('/items/:id/loan', async (c) => {
  const itemId = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, itemId);
  if (!item) return c.notFound();
  if (item.copies === 0) return c.text(c.get('i18n').t('item.nothing_to_lend'), 400);
  const body = await c.req.parseBody();
  const borrower = String(body['borrower'] ?? '').trim();
  const contact = String(body['contact'] ?? '').trim();
  // who has it and how to reach them: each refused over its length, never cut (§16 #123)
  const long = textProblem('borrower', 'borrower’s name', borrower, MAX_LOAN_NAME) ?? textProblem('contact', 'contact', contact, MAX_LOAN_CONTACT);
  if (long) return c.text(tooLong(c.get('i18n'), long), 400);
  if (borrower) {
    // which copy went out (§16 #75): only one of the item's own formats
    const edition = String(body['edition'] ?? '').trim();
    const lent = await lendIfFree(c.env.DB, {
      itemId,
      borrower,
      edition: formatsOf(item).includes(edition) ? edition : null,
      loanedOn: todayOf(c), // the device's day, not the server's (§16 #69)
      contact: contact || null,
      // a calendar date or none, as a connection's lend takes it: anything else couldn't round-trip through the export
      dueOn: isIsoDate(String(body['dueOn'] ?? '').trim()) ? String(body['dueOn']).trim() : null,
    });
    if (!lent) return c.text(c.get('i18n').t('loans.all_out'), 409);
  }
  return c.redirect(`/items/${itemId}`);
});

/** Records a borrow from someone not on Nalanda (§16 #82): only on an item not owned, one open at a time. */
loans.post('/items/:id/borrow', async (c) => {
  const itemId = Number(c.req.param('id'));
  const item = await getItem(c.env.DB, itemId);
  if (!item) return c.notFound();
  if (item.copies > 0) return c.text(c.get('i18n').t('loans.own_copy'), 400);
  const body = await c.req.parseBody();
  const lender = String(body['lender'] ?? '').trim();
  const contact = String(body['contact'] ?? '').trim();
  const note = String(body['note'] ?? '').trim();
  // refused over its length (§16 #123): each used to be cut, in UTF-16 units — through an emoji, now and then
  const long =
    textProblem('lender', 'lender’s name', lender, MAX_LOAN_NAME) ??
    textProblem('contact', 'contact', contact, MAX_LOAN_CONTACT) ??
    textProblem('note', 'note', note, MAX_LOAN_NOTE);
  if (long) return c.text(tooLong(c.get('i18n'), long), 400);
  if (lender) {
    const recorded = await borrowIfNotOwned(c.env.DB, {
      itemId,
      lender,
      borrowedOn: todayOf(c), // the device's day (§16 #69)
      contact: contact || null,
      dueOn: isIsoDate(String(body['dueOn'] ?? '').trim()) ? String(body['dueOn']).trim() : null,
      note: note || null,
    });
    if (!recorded) {
      // never lent and borrowed at once: a copy out on loan is ours, whatever the count says meanwhile
      const lent = (await activeLoansForItem(c.env.DB, itemId)).length > 0;
      return c.text(c.get('i18n').t(lent ? 'loans.lent_out' : 'loans.already_borrowed'), 409);
    }
  }
  return c.redirect(`/items/${itemId}`);
});

loans.post('/borrows/:id/return', async (c) => {
  await returnBorrow(c.env.DB, Number(c.req.param('id')), todayOf(c));
  const referer = c.req.header('referer');
  const back = referer && URL.canParse(referer) && new URL(referer).origin === new URL(c.req.url).origin ? referer : '/borrowed';
  return c.redirect(back);
});

loans.post('/loans/:id/return', async (c) => {
  await returnLoan(c.env.DB, Number(c.req.param('id')), todayOf(c));
  const referer = c.req.header('referer');
  // back where the return was pressed — only on this origin, and a Referer that isn't a URL just means /loans
  const back = referer && URL.canParse(referer) && new URL(referer).origin === new URL(c.req.url).origin ? referer : '/loans';
  return c.redirect(back);
});

export default loans;
