// The Content-Security-Policy (ARCH.md §16 #118): what every page may load and run, said to the browser, so that
// escaping is no longer the only thing between a string someone typed — or another household sent — and a script.
//
// One policy for every HTML answer, set in one place (the middleware in src/index.ts), and strict: scripts and styles
// from this origin's own files only — no inline <script>, no inline <style>, no style="" or on…="" attribute, no eval.
// A page that needs more asks for it here, by name, from its own route: cspAllow*(c) below. Nothing else loosens it,
// and no nonce exists anywhere — share pages are kept an hour per isolate, and a kept nonce is a constant.
//
// Pure: no D1, no R2, no fetch. test/csp.spec.ts holds every page to it, and public/_headers to the same words for
// the one page the Worker doesn't serve (offline.html).
import type { Context } from 'hono';
import type { AppEnv } from '../env';

/** What a route may add to its page's policy. Each is a named need, never a free-form source. */
export type CspExtras = {
  /** ZXing's WebAssembly barcode decoder is compiled on this page (the scanner: Add, a stocktake). */
  wasm?: boolean;
  /** Origins this page shows images from: a metadata provider's cover previews, a connected household's covers. */
  images?: string[];
};

/**
 * Every directive of the base policy, in the order it is sent.
 *
 * - `default-src 'none'`: whatever isn't named below is refused — frames, objects, media by URL, prefetch.
 * - `script-src 'self'`: public/*.js and public/vendor/ — no inline script, no eval, no other origin.
 * - `style-src 'self'`: public/app.css and a household's font sheet (/fonts/<key>.<format>.css) — no inline style.
 *   (A script setting `el.style.x` or a custom property is the CSSOM, which this doesn't govern.)
 * - `img-src 'self' data: blob:`: covers and icons here; `data:` for the QR codes qr.js draws, their blank
 *   placeholder and app.css's chevron; `blob:` for a cover photo read back before it is shrunk (app.js).
 * - `font-src 'self'`: the vendored faces and /fonts/<key>.
 * - `connect-src 'self'`: htmx and the scripts' own fetches — and nowhere else, so nothing on a page can be sent out.
 * - `manifest-src 'self'`, `worker-src 'self'`: the web app manifest and the service worker (/sw.js).
 * - `form-action 'self'`: a form posts here. (A link is not a form: a purchase link's `target="_blank"` is untouched.)
 * - `base-uri 'none'`: no <base> can re-point the page's relative addresses.
 * - `frame-ancestors 'none'`: nothing frames a page — X-Frame-Options: DENY says the same to older browsers.
 */
const BASE: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['default-src', ["'none'"]],
  ['script-src', ["'self'"]],
  ['style-src', ["'self'"]],
  ['img-src', ["'self'", 'data:', 'blob:']],
  ['font-src', ["'self'"]],
  ['connect-src', ["'self'"]],
  ['manifest-src', ["'self'"]],
  ['worker-src', ["'self'"]],
  ['form-action', ["'self'"]],
  ['base-uri', ["'none'"]],
  ['frame-ancestors', ["'none'"]],
];

/**
 * An address as a source a policy may name: its origin, `https://host[:port]` (or http, for a household on a local
 * network), and nothing else of it. The URL parser makes the host — lower case, punycode — so no character that
 * means something in a policy (`;`, `,`, a space, a quote) can come through; a `*.` host is kept for a provider whose
 * images live on numbered servers. Null for anything that isn't one.
 */
export function cspSource(value: string): string | null {
  const wildcard = /^https:\/\/\*\.[a-z0-9.-]+$/.test(value);
  let url: URL;
  try {
    url = new URL(wildcard ? value.replace('*.', '') : value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password || !url.hostname || !/^[a-z0-9.:[\]-]+$/.test(url.host)) return null;
  return wildcard ? `https://*.${url.host}` : url.origin;
}

/** The policy of an HTML page: the base, and whatever its route asked for. */
export function pagePolicy(extras: CspExtras = {}): string {
  const images = [...new Set((extras.images ?? []).map(cspSource).filter((s): s is string => s !== null))];
  return BASE.map(([name, sources]) => {
    const all = [...sources];
    // WebAssembly alone: 'wasm-unsafe-eval' lets a module be compiled and nothing else — eval and new Function stay refused
    if (name === 'script-src' && extras.wasm) all.push("'wasm-unsafe-eval'");
    if (name === 'img-src') all.push(...images);
    return `${name} ${all.join(' ')}`;
  }).join('; ');
}

/**
 * The policy of everything that is not a page — JSON, CSV, a feed's XML, plain text, a redirect: nothing in it is
 * meant to load or run anything, and opened in a tab on its own, nothing does. (A stylesheet or a script is governed
 * by the page that uses it, not by its own header.)
 */
export const BARE_POLICY = "default-src 'none'; frame-ancestors 'none'";

/**
 * What the app may ask the browser for, and what it never does: the camera, for scanning; the clipboard, to copy a
 * recovery code; passkeys, to sign in; the rest switched off, for this origin and any frame — a script that got in could not turn them on.
 */
export const PERMISSIONS_POLICY = [
  'camera=(self)',
  'clipboard-write=(self)',
  'accelerometer=()',
  'bluetooth=()',
  'display-capture=()',
  'encrypted-media=()',
  'geolocation=()',
  'gyroscope=()',
  'hid=()',
  'idle-detection=()',
  'magnetometer=()',
  'microphone=()',
  'midi=()',
  'payment=()',
  'publickey-credentials-create=(self)', // passkeys, made and used here only (§16 #131)
  'publickey-credentials-get=(self)',
  'screen-wake-lock=()',
  'serial=()',
  'usb=()',
  'xr-spatial-tracking=()',
].join(', ');

const extrasOf = (c: Context<AppEnv>): CspExtras => {
  const held = c.get('csp') as CspExtras | undefined;
  if (held) return held;
  const made: CspExtras = {};
  c.set('csp', made);
  return made;
};

/** This page compiles ZXing's WebAssembly decoder (public/scanner.js): the scanner's pages, and only those. */
export function cspAllowWasm(c: Context<AppEnv>): void {
  extrasOf(c).wasm = true;
}

/**
 * This page shows images from these origins — before a cover is stored, a provider's preview is the provider's own
 * address (PREVIEW_IMAGE_SOURCES in src/metadata/index.ts), and a connected household's cover is on its own instance.
 * Anything that isn't an origin is dropped (cspSource), so an address from another instance can add only itself.
 */
export function cspAllowImages(c: Context<AppEnv>, origins: readonly string[]): void {
  const extras = extrasOf(c);
  extras.images = [...(extras.images ?? []), ...origins];
}

/** The Content-Security-Policy a response of this type gets, from what its route asked for. */
export function policyFor(contentType: string | null, extras: CspExtras | undefined): string {
  return /^text\/html\b/i.test(contentType ?? '') ? pagePolicy(extras) : BARE_POLICY;
}
