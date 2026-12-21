// How much of a request's body the app will read (ARCH.md §16 #123). Every POST's body is read here, up to a ceiling
// for its kind, before its handler sees it: a body over the ceiling is answered 413 and abandoned — before any D1
// call, and before a password is hashed. The count is of the bytes that arrive, not of what Content-Length claims: a
// chunked body has no length to check, and a declared one can lie.
import type { Context, Next } from 'hono';
import type { AppEnv } from '../env';

/** Reads at most `maxBytes` of a body, abandoning the stream past that. Null when too large. */
export async function readLimited(
  message: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  maxBytes: number,
): Promise<Uint8Array | null> {
  if (Number(message.headers.get('content-length') ?? '0') > maxBytes) {
    await message.body?.cancel();
    return null;
  }
  if (!message.body) return new Uint8Array();
  const reader = message.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * A form anyone can post without a session — login, setup, a pairing code, a one-time link's new password, a
 * recovery code. The largest of them is a username, a password and a secret: well under a kilobyte.
 */
export const PUBLIC_BODY_BYTES = 16 * 1024;
/**
 * A signed-in form that isn't multipart. The longest a page of ours posts this way is a review — 10,000 characters,
 * at most 120 KB percent-encoded (the item form itself is multipart, below).
 */
export const FORM_BODY_BYTES = 1024 * 1024;
/** A signed-in multipart form: a cover photo (4 MB, src/lib/covers.ts) or a font (2 MB) and the fields beside it. */
export const UPLOAD_BODY_BYTES = 8 * 1024 * 1024;
/** A signed-in JSON post: an import's batch of rows (public/import.js keeps a batch well under this). */
export const JSON_BODY_BYTES = 8 * 1024 * 1024;

/**
 * The POSTs that need no session (src/routes/auth.tsx). `test/body-limits.spec.ts` posts an oversized body to every
 * POST route the app registers, signed out, and fails on one that is neither refused here nor sent to sign in — so a
 * public POST added without its name here is found. Connections' own routes (`/federation/…`) read their bodies
 * through readLimited with their own ceilings (src/federation/config.ts) and are left to them.
 */
const PUBLIC_POSTS: ReadonlySet<string> = new Set(['/auth/login', '/auth/logout', '/pair', '/pair/scan', '/pair/scan/status', '/passkey/finish', '/passkey/start', '/recover', '/setup']);
export const isPublicPost = (path: string): boolean => PUBLIC_POSTS.has(path) || path.startsWith('/join/');

const hasBody = (method: string) => method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';

/** The ceiling for a signed-in request, by what it says it carries. */
export function signedInBodyBytes(contentType: string | undefined): number {
  const type = (contentType ?? '').toLowerCase();
  if (type.startsWith('multipart/form-data')) return UPLOAD_BODY_BYTES;
  if (type.startsWith('application/json')) return JSON_BODY_BYTES;
  return FORM_BODY_BYTES;
}

const TOO_LARGE = 'That is more than this form takes. Nothing was saved.';

/** Reads the body up to `max` and hands the handler a request that holds it, or answers 413. */
async function limited(c: Context<AppEnv>, next: Next, max: number) {
  const bytes = await readLimited(c.req.raw, max);
  if (!bytes) return c.text(TOO_LARGE, 413);
  // the same request — its address, its headers, Cloudflare's own `cf` — over the bytes just read
  c.req.raw = new Request(c.req.raw, { body: bytes });
  return next();
}

/** Before the public routes: a public POST reads at most PUBLIC_BODY_BYTES. Everything else passes untouched. */
export async function publicBodyLimit(c: Context<AppEnv>, next: Next) {
  if (!hasBody(c.req.method) || !isPublicPost(c.req.path)) return next();
  return limited(c, next, PUBLIC_BODY_BYTES);
}

/** After the session middleware: a signed-in request reads at most what its kind takes. */
export async function signedInBodyLimit(c: Context<AppEnv>, next: Next) {
  if (!hasBody(c.req.method)) return next();
  return limited(c, next, signedInBodyBytes(c.req.header('content-type')));
}
