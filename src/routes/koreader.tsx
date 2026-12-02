// A member's KOReader devices and the books they report (ARCH.md §16 #116) — the signed-in side, under /account.
// The device's own requests are src/routes/kosync.ts. Everything here is the member's own: a device, a reported
// book and a link are found by the account's id and key, so another member's is "not found", admin or not.
import { Hono } from 'hono';
import {
  createKosyncDevice,
  dismissKosyncDocument,
  kosyncDocument,
  linkKosyncDocument,
  restoreKosyncDocuments,
  revokeKosyncDevice,
  searchItems,
  unlinkKosyncDocument,
} from '../db/queries';
import type { AppEnv } from '../env';
import { cleanDeviceName, hashSyncKey, MAX_KOSYNC_DEVICES, md5Hex, newSyncPassword, newSyncUsername } from '../lib/kosync';
import { KoreaderLinkPage } from '../views/koreader';
import { page } from '../views/layout';
import { accountPage, kosyncServer } from './account';

const koreader = new Hono<AppEnv>();

/** A row's id from a path, or null. */
const rowId = (raw: string): number | null => (/^\d{1,15}$/.test(raw) ? Number(raw) : null);

/** The books a search finds for the picker: the library's own search, books only, the twenty best. */
const PICKER_LIMIT = 20;

/**
 * Adds a device: a generated sync username and password, shown on the page this once. Kept is the SHA-256 of the MD5
 * KOReader will send for that password — never the password. (A session with a temporary password never gets here:
 * the session middleware sends it back to Account.)
 */
koreader.post('/account/koreader', async (c) => {
  const user = c.get('user');
  if (user.mustChangePassword) return c.redirect('/account');
  const { t } = c.get('i18n');
  const body = await c.req.parseBody();
  const name = cleanDeviceName(body['name']);
  if (!name) {
    c.status(422);
    return accountPage(c, { koreaderError: t('koreader.name_required') });
  }
  const username = newSyncUsername();
  const password = newSyncPassword();
  const id = await createKosyncDevice(c.env.DB, user, name, username, await hashSyncKey(await md5Hex(password)));
  if (id === null) {
    c.status(422);
    return accountPage(c, { koreaderError: t('koreader.full', { max: MAX_KOSYNC_DEVICES }) });
  }
  c.header('cache-control', 'no-store'); // shown this once: never from the back button's cache either
  return accountPage(c, { koreaderFresh: { name, server: kosyncServer(c.req.url), username, password } });
});

koreader.post('/account/koreader/:id/revoke', async (c) => {
  const id = rowId(c.req.param('id'));
  if (id !== null) await revokeKosyncDevice(c.env.DB, c.get('user').id, id);
  return c.redirect('/account#koreader');
});

/** Every book set aside comes back to the list. (Registered before the routes that take a document's id.) */
koreader.post('/account/koreader/documents/restore', async (c) => {
  await restoreKosyncDocuments(c.env.DB, c.get('user'));
  return c.redirect('/account#koreader-books');
});

/** "Which book is this?" — the member's own reported file, and a search of the library's books to link it to. */
koreader.get('/account/koreader/documents/:id', async (c) => {
  const { t } = c.get('i18n');
  const id = rowId(c.req.param('id'));
  const doc = id === null ? null : await kosyncDocument(c.env.DB, c.get('user'), id);
  if (!doc) return c.redirect('/account?koreader=gone#koreader-books');
  const q = (c.req.query('q') ?? '').trim().slice(0, 200);
  const books = q ? (await searchItems(c.env.DB, `${q} type:book`, PICKER_LIMIT)).filter((i) => i.mediaType === 'book') : [];
  return page(c, t('koreader.link_title'), <KoreaderLinkPage doc={doc} q={q} books={books} />);
});

koreader.post('/account/koreader/documents/:id/link', async (c) => {
  const id = rowId(c.req.param('id'));
  const body = await c.req.parseBody();
  const item = rowId(String(body['item'] ?? ''));
  const linked = id !== null && item !== null && (await linkKosyncDocument(c.env.DB, c.get('user'), id, item));
  return c.redirect(`/account?koreader=${linked ? 'linked' : 'gone'}#koreader-books`);
});

koreader.post('/account/koreader/documents/:id/unlink', async (c) => {
  const id = rowId(c.req.param('id'));
  if (id !== null) await unlinkKosyncDocument(c.env.DB, c.get('user'), id);
  return c.redirect('/account#koreader-books');
});

koreader.post('/account/koreader/documents/:id/dismiss', async (c) => {
  const id = rowId(c.req.param('id'));
  if (id !== null) await dismissKosyncDocument(c.env.DB, c.get('user'), id);
  return c.redirect('/account#koreader-books');
});

export default koreader;
