// Passkeys (ARCH.md §16 #131): the login page's button, and the list on Account. The two public POSTs are mounted with
// the login page, the rest behind the session middleware. public/passkeys.js talks to the browser.
import { type Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import {
  addPasskey,
  forgetLoginAttempt,
  getUserById,
  LOGIN_ATTEMPT_WINDOW_MINUTES,
  MAX_PASSKEYS,
  passkeyAccount,
  type PasskeyRow,
  passkeysOf,
  recordLoginAttempt,
  removePasskey,
  usePasskey,
} from '../db/queries';
import type { AppEnv } from '../env';
import { accountIdentity, b64url, hasSessionSecret, verifyPassword } from '../lib/auth';
import { ledgerDate } from '../lib/dates';
import { deviceName } from '../lib/devices';
import { ALGORITHMS, CHALLENGE_COOKIE, CHALLENGE_SECONDS, type ChallengeFor, CREDENTIAL_ID, newChallenge, readChallenge, verifyNewPasskey, verifySignIn } from '../lib/webauthn';
import { useI18n } from '../views/i18n';
import { clientIp, signIn } from './auth';

const cookieFor = (c: Context<AppEnv>) => ({ path: '/', httpOnly: true, sameSite: 'Strict' as const, secure: new URL(c.req.url).protocol === 'https:' });

async function challenge(c: Context<AppEnv>, secret: string, purpose: ChallengeFor): Promise<string> {
  const made = await newChallenge(secret, purpose);
  setCookie(c, CHALLENGE_COOKIE, made.cookie, { ...cookieFor(c), maxAge: CHALLENGE_SECONDS });
  c.header('cache-control', 'no-store');
  return made.challenge;
}

/** The challenge this browser was given, gone from it either way. */
async function given(c: Context<AppEnv>, secret: string, purpose: ChallengeFor) {
  const held = getCookie(c, CHALLENGE_COOKIE);
  deleteCookie(c, CHALLENGE_COOKIE, cookieFor(c));
  return readChallenge(secret, purpose, held);
}

// ---------- signing in ----------

export const passkeySignIn = new Hono<AppEnv>();

passkeySignIn.post('/passkey/start', async (c) => {
  const secret = c.env.SESSION_SECRET;
  if (!hasSessionSecret(secret)) return c.json({ error: 'unavailable' }, 503);
  return c.json({ challenge: await challenge(c, secret, 'sign-in') });
});

/**
 * No throttle: there is nothing to guess — a signature by a key this instance holds the other half of — and an answer
 * without a genuine challenge is refused before any D1 call. So a passkey still signs in while passwords are shut out (#121).
 */
passkeySignIn.post('/passkey/finish', async (c) => {
  const secret = c.env.SESSION_SECRET;
  if (!hasSessionSecret(secret)) return c.redirect('/login');
  const asked = await given(c, secret, 'sign-in');
  const form = await c.req.parseBody();
  const id = form['id'];
  const account = asked && typeof id === 'string' && CREDENTIAL_ID.test(id) ? await passkeyAccount(c.env.DB, id) : null;
  const good =
    account && asked && (await verifySignIn(form, account, asked.challenge, new URL(c.req.url).origin)) && (await usePasskey(c.env.DB, id as string, asked.at));
  if (!good) return c.redirect('/login?passkey=failed');
  await signIn(c, secret, account);
  return c.redirect('/');
});

/** On the login page: hidden until passkeys.js finds a browser that can. */
export const PasskeyButton = () => {
  const { t } = useI18n();
  return (
    <form method="post" action="/passkey/finish" class="passkey-sign-in" data-passkey="sign-in" hidden>
      {['id', 'client', 'authenticator', 'signature'].map((name) => (
        <input type="hidden" name={name} />
      ))}
      <button type="submit" class="btn">
        {t('login.with_passkey')}
      </button>
      <p class="error" role="alert" data-passkey-problem hidden>
        {t('login.passkey_failed')}
      </p>
      <script src="/passkeys.js" defer></script>
    </form>
  );
};

// ---------- on Account ----------

const OUTCOMES = ['added', 'removed', 'failed', 'full'] as const;
type Outcome = (typeof OUTCOMES)[number];
export const passkeyOutcome = (raw: string | undefined): Outcome | undefined => OUTCOMES.find((o) => o === raw);

export const PasskeysPanel = ({ passkeys, outcome }: { passkeys: PasskeyRow[]; outcome?: Outcome }) => {
  const { t } = useI18n();
  const wrong = outcome === 'failed' || outcome === 'full';
  return (
    <article class="panel form-card account-card" id="passkeys">
      <p class="eyebrow">{t('passkeys.title')}</p>
      <p class="muted">{t('passkeys.intro')}</p>
      {outcome ? (
        <p class={wrong ? 'error' : 'notice'} role={wrong ? 'alert' : 'status'}>
          {t(`passkeys.outcome_${outcome}`, { max: MAX_PASSKEYS })}
        </p>
      ) : null}
      {passkeys.length ? (
        <ul class="device-list">
          {passkeys.map((p) => (
            <li>
              <span>
                <strong>{p.name || t('account.device_unknown')}</strong>
                <br />
                <small class="muted">
                  {p.usedAt
                    ? t('passkeys.dates', { added: ledgerDate(p.createdAt), used: new Date(p.usedAt).toISOString().slice(0, 10) })
                    : t('passkeys.added', { added: ledgerDate(p.createdAt) })}
                </small>
              </span>
              <form method="post" action="/account/passkeys/remove" class="inline-form">
                <input type="hidden" name="id" value={p.id} />
                <button type="submit" class="btn" aria-label={t('passkeys.remove_named', { name: p.name || t('account.device_unknown'), added: ledgerDate(p.createdAt) })}>
                  {t('passkeys.remove')}
                </button>
              </form>
            </li>
          ))}
        </ul>
      ) : null}
      {passkeys.length < MAX_PASSKEYS ? (
        <form method="post" action="/account/passkeys" data-passkey="add">
          {['id', 'client', 'authenticator', 'publicKey', 'algorithm'].map((name) => (
            <input type="hidden" name={name} />
          ))}
          <label>
            {t('passkeys.password')}
            <input type="password" name="current" required autocomplete="current-password" aria-describedby="passkey-error" />
          </label>
          <p class="error" role="alert" id="passkey-error" data-passkey-problem hidden>
            {t('passkeys.outcome_failed')}
          </p>
          <button type="submit">{t('passkeys.add')}</button>
          <script src="/passkeys.js" defer></script>
        </form>
      ) : null}
      <p class="muted form-note">{t('passkeys.note')}</p>
    </article>
  );
};

const passkeys = new Hono<AppEnv>();
const back = (outcome: Outcome) => `/account?passkey=${outcome}#passkeys`;

/** The password first, under login's throttle, as a recovery code asks it: whoever holds only a session can't leave themselves a way in. */
passkeys.post('/account/passkeys/start', async (c) => {
  const secret = c.env.SESSION_SECRET;
  const { t } = c.get('i18n');
  const user = await getUserById(c.env.DB, c.get('user').id);
  if (!user || !hasSessionSecret(secret)) return c.json({ error: t('passkeys.outcome_failed') }, 400);
  const attempt = await recordLoginAttempt(c.env.DB, clientIp(c), user.username, { signedIn: true });
  if (!attempt) return c.json({ error: t('login.too_many', { minutes: LOGIN_ATTEMPT_WINDOW_MINUTES }) }, 429);
  if (!(await verifyPassword(String((await c.req.parseBody())['current'] ?? ''), user.passwordHash))) return c.json({ error: t('account.wrong_current') }, 403);
  await forgetLoginAttempt(c.env.DB, attempt);
  const identity = accountIdentity(user);
  return c.json({
    challenge: await challenge(c, secret, `add:${identity}`),
    // what the device files it under: an opaque handle, and the names its owner knows this account by
    handle: b64url.encode(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`passkey-user:${identity}`))),
    username: user.username,
    displayName: user.displayName ?? user.username,
    algorithms: Object.keys(ALGORITHMS).map(Number),
    have: (await passkeysOf(c.env.DB, user.id)).map((p) => p.id),
  });
});

passkeys.post('/account/passkeys', async (c) => {
  const secret = c.env.SESSION_SECRET;
  if (!hasSessionSecret(secret)) return c.redirect('/login');
  const user = c.get('user');
  const asked = await given(c, secret, `add:${accountIdentity(user)}`);
  const made = asked && (await verifyNewPasskey(await c.req.parseBody(), asked.challenge, new URL(c.req.url).origin));
  if (!made) return c.redirect(back('failed'));
  const added = await addPasskey(c.env.DB, user.id, { ...made, name: deviceName(c.req.header('user-agent')) });
  return c.redirect(back(added ? 'added' : 'full'));
});

passkeys.post('/account/passkeys/remove', async (c) => {
  await removePasskey(c.env.DB, c.get('user').id, String((await c.req.parseBody())['id'] ?? ''));
  return c.redirect(back('removed'));
});

export default passkeys;
