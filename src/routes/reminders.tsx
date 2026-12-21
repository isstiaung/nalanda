// Reminders of due dates on a member's own device (ARCH.md §16 #130): the switch on Account, and what the service
// worker asks when it is woken. The hourly run that wakes it is src/reminders.ts.
import { Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { dueOn, pushDevice, removePushDevice, savePushDevice } from '../db/queries';
import type { AppEnv } from '../env';
import { federationOffline } from '../federation/offline';
import { TZ_COOKIE, zoneOf } from '../lib/dates';
import { loadPushKey, pushEndpoint, wake } from '../lib/push';
import { Fill, useI18n } from '../views/i18n';
import { todayOf } from '../views/layout';

const reminders = new Hono<AppEnv>();

const OUTCOMES = ['on', 'off', 'sent', 'failed', 'refused'] as const;
type Outcome = (typeof OUTCOMES)[number];
export const reminderOutcome = (raw: string | undefined): Outcome | undefined => OUTCOMES.find((o) => o === raw);

export type RemindersPanelProps = { publicKey: string; on: boolean; session: boolean; outcome?: Outcome };

export const RemindersPanel = ({ publicKey, on, session, outcome }: RemindersPanelProps) => {
  const { t } = useI18n();
  const wrong = outcome === 'failed' || outcome === 'refused';
  return (
    <article class="panel form-card account-card" id="reminders">
      <p class="eyebrow">{t('reminders.title')}</p>
      <p>{t('reminders.intro')}</p>
      {outcome ? (
        <p class={wrong ? 'error' : 'notice'} role={wrong ? 'alert' : 'status'}>
          {t(`reminders.outcome_${outcome}`)}
        </p>
      ) : null}
      {!session ? (
        <p class="muted">{t('reminders.sign_in_again')}</p>
      ) : on ? (
        <div class="reminder-actions">
          <form method="post" action="/account/reminders/test" class="inline-form">
            <button type="submit">{t('reminders.test')}</button>
          </form>
          <form method="post" action="/account/reminders/off" class="inline-form">
            <button type="submit" class="btn">
              {t('reminders.turn_off')}
            </button>
          </form>
        </div>
      ) : (
        <form method="post" action="/account/reminders" data-reminders={publicKey}>
          <input type="hidden" name="endpoint" />
          <p class="muted">{t('reminders.lock_screen')}</p>
          <p class="error" role="alert" data-reminders-problem="unsupported" hidden>
            {t('reminders.unsupported')}
          </p>
          <p class="error" role="alert" data-reminders-problem="denied" hidden>
            {t('reminders.denied')}
          </p>
          <p class="error" role="alert" data-reminders-problem="failed" hidden>
            {t('reminders.outcome_failed')}
          </p>
          <button type="submit">{t('reminders.turn_on')}</button>
          <script src="/reminders.js" defer></script>
        </form>
      )}
    </article>
  );
};

/** For an admin of a library with no key to send with: that there are reminders, and where the two commands are. */
export const RemindersNeedKey = () => {
  const { t } = useI18n();
  return (
    <article class="panel form-card account-card" id="reminders">
      <p class="eyebrow">{t('reminders.title')}</p>
      <p class="muted">
        <Fill
          text={t('reminders.no_key')}
          with={{ how: <a href="https://github.com/isstiaung/nalanda/blob/main/runbooks/deploy.md#reminders">{t('reminders.no_key_how')}</a> }}
        />
      </p>
    </article>
  );
};

const back = (outcome: Outcome) => `/account?reminders=${outcome}#reminders`;

reminders.post('/account/reminders', async (c) => {
  const sessionId = c.get('sessionId');
  if (!(await loadPushKey(c.env.PUSH_PRIVATE_KEY))) return c.notFound();
  const endpoint = pushEndpoint((await c.req.parseBody())['endpoint']);
  if (!endpoint || !sessionId) return c.redirect(back('refused'));
  const { origin } = new URL(c.req.url);
  await savePushDevice(c.env.DB, { endpoint, userId: c.get('user').id, sessionId, zone: zoneOf(getCookie(c, TZ_COOKIE)), origin });
  return c.redirect(back('on'));
});

reminders.post('/account/reminders/off', async (c) => {
  const sessionId = c.get('sessionId');
  if (sessionId) await removePushDevice(c.env.DB, sessionId);
  return c.redirect(back('off'));
});

/** Wakes this device now, through the same path a morning's reminder takes. */
reminders.post('/account/reminders/test', async (c) => {
  const key = await loadPushKey(c.env.PUSH_PRIVATE_KEY);
  const sessionId = c.get('sessionId');
  const device = key && sessionId ? await pushDevice(c.env.DB, sessionId) : null;
  if (!key || !device) return c.notFound();
  const outcome = federationOffline(c.env) ? 'failed' : await wake(key, device);
  if (outcome === 'gone') await removePushDevice(c.env.DB, sessionId!);
  return c.redirect(back(outcome === 'sent' ? 'sent' : 'failed'));
});

/** How many things a notification names before it only counts the rest. */
const NAMED = 4;

/** What a woken service worker shows, in the member's language. Read fresh, so a book returned at breakfast isn't in it. */
reminders.get('/reminders/due', async (c) => {
  const { t, n } = c.get('i18n');
  const due = await dueOn(c.env.DB, todayOf(c));
  const lines = due
    .slice(0, NAMED)
    .map((d) => t(d.kind === 'loan' ? 'reminders.loan' : 'reminders.borrow', { title: d.title, name: d.name, date: d.dueOn }));
  if (due.length > NAMED) lines.push(t('reminders.more', { count: due.length - NAMED }));
  return c.json({
    title: due.length ? n('reminders.due', due.length) : t('reminders.nothing'),
    body: lines.join('\n'),
    url: due.length && due.every((d) => d.kind === 'borrow') ? '/borrowed' : '/loans',
  });
});

export default reminders;
