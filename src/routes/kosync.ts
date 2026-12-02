// KOReader progress sync (ARCH.md §16 #116): Nalanda as a "kosync" server, under /kosync — the address a member types
// into KOReader as its custom sync server. The five routes of the reference server (koreader/koreader-sync-server),
// answering in its shapes and status codes:
//
//   POST /kosync/users/create            refused, 402: a device is made on the Account page, never from the device
//   GET  /kosync/users/auth              200 {"authorized":"OK"} | 401
//   PUT  /kosync/syncs/progress          200 {"document","timestamp"} | 401 | 403
//   GET  /kosync/syncs/progress/:document  200 {} or the last report | 401
//   GET  /kosync/healthcheck             200 {"state":"OK"}
//
// Public, before the session middleware (src/index.ts): a cookie signs nobody in here, and nothing here reads one.
// Each request is its own sign-in — `x-auth-user` (the device's generated sync username) and `x-auth-key` (the MD5
// of its generated password, as KOReader sends it), looked up as a SHA-256. All a device can do is keep its
// owner's place in a file, and, for a file its owner linked to a book, record a page on that member's own read.
//
// A GET never writes (§16 #120): a failed GET is answered 401 and counted nowhere; it is a failed PUT that is
// counted — by sync username, by address and across the instance, in a table of its own, so a reader with a stale
// password can neither shut the household's sign-in (§16 #121) nor lock its owner's account. A device whose username
// or address is at its limit is refused 429 on every method, its right key included.
import { Hono, type Context } from 'hono';
import { kosyncCheck, kosyncCheckCounting, kosyncProgress, kosyncReport, type SyncAuth, type SyncCaller } from '../db/queries';
import type { AppEnv } from '../env';
import { readLimited } from '../federation/http';
import { addressKey } from '../lib/client-address';
import { documentKey, hashSyncKey, KOSYNC_WINDOW_MINUTES, MAX_KOSYNC_BODY_BYTES, parseReport, syncUsername } from '../lib/kosync';
import { clearSharePageCache } from './share';

const kosync = new Hono<AppEnv>();

/** /kosync and everything under it: the paths src/index.ts exempts from its Origin check, and nothing else. */
export const isKosyncPath = (path: string): boolean => path === '/kosync' || path.startsWith('/kosync/');

/** The reference server's errors, by its codes — and two of ours (402's wording, 429). KOReader shows `message` to its reader. */
const ERRORS = {
  unauthorized: [401, 2001, 'Unauthorized'],
  invalid: [403, 2003, 'Invalid request'],
  document: [403, 2004, "Field 'document' not provided."],
  registration: [402, 2005, 'Registration is off here. In Nalanda, open Account and add a KOReader device; then choose Login in KOReader with the username and password it shows.'],
  tooLarge: [413, 2003, 'Invalid request'],
  throttled: [429, 2429, `Too many failed sign-ins. Wait ${KOSYNC_WINDOW_MINUTES} minutes — or, if this device's password is out of date, add a new KOReader device on your Nalanda Account page.`],
  notFound: [404, 2404, 'Not found'],
} as const;

function answer(c: Context<AppEnv>, body: Record<string, unknown>, status: 200 | 401 | 402 | 403 | 404 | 413 | 429 = 200) {
  c.header('cache-control', 'no-store');
  return c.json(body, status);
}

const refuse = (c: Context<AppEnv>, error: keyof typeof ERRORS) => {
  const [status, code, message] = ERRORS[error];
  return answer(c, { code, message }, status);
};

/** Who the request says it is. The key is hashed whatever it is, so a made-up username costs what a real one does. */
async function caller(c: Context<AppEnv>): Promise<SyncCaller> {
  return {
    username: syncUsername(c.req.header('x-auth-user')),
    keyHash: await hashSyncKey(c.req.header('x-auth-key')),
    address: addressKey(c.req.header('cf-connecting-ip')),
  };
}

/** The refusal for a request that did not sign in — the same for a username nobody has and a key that is wrong. */
const refused = (c: Context<AppEnv>, auth: Exclude<SyncAuth, { is: 'ok' }>) => refuse(c, auth.is === 'locked' ? 'throttled' : 'unauthorized');

kosync.get('/kosync/healthcheck', (c) => answer(c, { state: 'OK' }));

/** Registration through the protocol is off, always: the body is not read. */
kosync.post('/kosync/users/create', async (c) => {
  await c.req.raw.body?.cancel();
  return refuse(c, 'registration');
});

/** KOReader's "Login". Reads; writes nothing. */
kosync.get('/kosync/users/auth', async (c) => {
  const auth = await kosyncCheck(c.env.DB, await caller(c));
  return auth.is === 'ok' ? answer(c, { authorized: 'OK' }) : refused(c, auth);
});

/** What this member's devices last reported for a document: `{}` when nothing, as the reference server answers. */
kosync.get('/kosync/syncs/progress/:document', async (c) => {
  const who = await caller(c);
  const document = documentKey(c.req.param('document'));
  if (!document) {
    const auth = await kosyncCheck(c.env.DB, who);
    return auth.is === 'ok' ? refuse(c, 'document') : refused(c, auth);
  }
  const { auth, found } = await kosyncProgress(c.env.DB, who, document);
  if (auth.is !== 'ok') return refused(c, auth);
  if (!found) return answer(c, {});
  return answer(c, { document, percentage: found.percentage, progress: found.progress, device: found.device, device_id: found.deviceId, timestamp: found.syncedAt });
});

/** A progress report: kept as the member's latest for that document, and — once linked — a page on their own read. */
kosync.put('/kosync/syncs/progress', async (c) => {
  const who = await caller(c);
  const raw = await readLimited(c.req.raw, MAX_KOSYNC_BODY_BYTES);
  let body: unknown = null;
  if (raw) {
    try {
      body = JSON.parse(new TextDecoder().decode(raw));
    } catch {
      body = null;
    }
  }
  const report = parseReport(body);
  if (typeof report === 'string') {
    // nothing to keep: who is asking is still checked first, as the reference server does, and a failure counted
    const auth = await kosyncCheckCounting(c.env.DB, who);
    if (auth.is !== 'ok') return refused(c, auth);
    return refuse(c, raw === null ? 'tooLarge' : report === 'document' ? 'document' : 'invalid');
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const { auth, moved } = await kosyncReport(c.env.DB, who, report, timestamp);
  if (auth.is !== 'ok') return refused(c, auth);
  // A page on a read is what a share page may show (progress, with its switch; Reading now): this isolate's copies
  // go, as they do after a page typed in the app. Only when a page was written — a report that moves nothing, or
  // that signs nobody in, empties no cache however often it is sent.
  if (moved) clearSharePageCache();
  return answer(c, { document: report.document, timestamp });
});

/**
 * A server typed with a slash at the end (`https://…/kosync/`) makes KOReader ask for `/kosync//users/auth`: the same
 * request, answered as if the slashes were one. Only doubled slashes are folded, and only once — never into a path
 * outside the prefix, which keeps `/kosync` and everything under it the one thing this router answers.
 */
kosync.all('/kosync/*', (c) => {
  const url = new URL(c.req.url);
  const folded = url.pathname.replace(/\/{2,}/g, '/');
  if (folded !== url.pathname && (folded === '/kosync' || folded.startsWith('/kosync/'))) {
    url.pathname = folded;
    return kosync.fetch(new Request(url, c.req.raw), c.env, c.executionCtx);
  }
  return refuse(c, 'notFound');
});
/** Nothing else under the prefix goes on to the session middleware: not a route, whoever asks, with whatever cookie. */
kosync.all('/kosync', (c) => refuse(c, 'notFound'));

export default kosync;
