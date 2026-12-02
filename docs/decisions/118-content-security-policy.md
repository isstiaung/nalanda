# §16 #118 — A Content-Security-Policy on every page: its own files only, nothing inline, no eval, no nonce

**Decided:** 2026-12-02. Cited as `ARCH.md §16 #118`; "§N" is a section of [ARCH.md](../../ARCH.md), "#N" another decision here.

Until now no page carried a Content-Security-Policy. hono/jsx's escaping was the only thing between a string someone
typed — a shelf's name, a review, a household's name sent by another instance — and a script running as whoever
opened the page. What stood in the way of a policy was small: two inline scripts in the layout's `<head>`, one on
the offline page, a `<style>` naming a household's display font (#96), two constant `onsubmit="return false"`
attributes on the import forms, and fourteen `style=""` attributes (bars' widths, a few margins).

**The policy.** Every HTML answer the Worker gives carries:

```
default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self';
connect-src 'self'; manifest-src 'self'; worker-src 'self'; form-action 'self'; base-uri 'none';
frame-ancestors 'none'
```

No `'unsafe-inline'`, no `'unsafe-eval'`, no other origin, and **no nonce or hash anywhere**: share pages are kept
an hour per isolate (#19), and a nonce that is kept is a constant. Each source, and why it is there:

| Directive | Allows | Because |
|---|---|---|
| `script-src 'self'` | `public/*.js`, `public/vendor/` (htmx, ZXing, qrcode) | every script is a file; ZXing is loaded with `import()` from this origin |
| `style-src 'self'` | `public/app.css`, `/fonts/<key>.<format>.css` | the one stylesheet, and a household's font sheet (below) |
| `img-src 'self'` | `/covers/<key>`, icons, the mark | |
| `img-src data:` | the QR codes `qr.js` draws (a canvas exported as a PNG), their blank placeholder, the mark it reads back as an SVG, `app.css`'s chevron | all made on the page from its own data |
| `img-src blob:` | a picked cover photo read back before it is shrunk (`app.js`, where `createImageBitmap` is missing) | the file the person just chose |
| `font-src 'self'` | `public/vendor/fonts/`, `/fonts/<key>` | |
| `connect-src 'self'` | htmx, the scripts' own `fetch`es, the service worker's registration | and nowhere else: nothing on a page can be sent out by script |
| `manifest-src`, `worker-src 'self'` | `/manifest.webmanifest`, `/sw.js` | |
| `form-action 'self'` | every form posts here | a link is not a form: a purchase link's `target="_blank"` (#53) is untouched |
| `base-uri 'none'`, `frame-ancestors 'none'` | — | no `<base>`; nothing frames a page. `X-Frame-Options` is now `DENY` (it was `SAMEORIGIN`; nothing framed itself), for browsers that read only that |

What needs no source: the camera's stream is a `MediaStream` set as `srcObject`, not a URL (`media-src` stays
`'none'`); the export's download is a `blob:` navigation by `a[download]`; canvas reads (the spine view's colours,
#109) are same-origin images; Open Graph and feed `<link>`s are read by other programs, not loaded by the page.

Anything that is not a page — JSON, CSV, a feed's XML, text, a redirect, the font sheet — gets
`default-src 'none'; frame-ancestors 'none'`. A cover and a font keep the sandboxing policy they were already
served with (`serveCover()`, `serveFont()`).

**Where it is set.** One middleware in `src/index.ts`, registered before every route, so it runs after each on the
way out: a page, an htmx partial, a share page from the isolate's cache, the login redirect, a 404, the CSRF
refusal, a 500 from `onError`. It sets the header only where a handler has not (covers, fonts), choosing by
`Content-Type`. The words live in `src/lib/csp.ts` (`pagePolicy()`, `BARE_POLICY`), which is pure.
`public/offline.html` is served by Cloudflare before the Worker runs, so its policy is two lines in
`public/_headers` — held to `pagePolicy({ wasm: true })` word for word by a test.

**How one route loosens it — by name, never by hand.** A route calls one of two functions before it renders, and
the middleware adds exactly that to that response:

- `cspAllowWasm(c)` — adds `'wasm-unsafe-eval'` to `script-src`. ZXing's barcode decoder is WebAssembly, and
  compiling a module needs it. It allows WebAssembly and nothing else: `eval` and `new Function` stay refused. Only
  the pages with the scanner ask: `/add`, `/libraries/:id/stocktake` (and `offline.html`, in `_headers`).
- `cspAllowImages(c, origins)` — adds origins to `img-src`. Two uses:
  - **a provider's cover previews**, shown from the provider's own address before anything is stored:
    `PREVIEW_IMAGE_SOURCES` in `src/metadata/provider.ts` — Open Library's cover host and the Internet Archive
    hosts it redirects to (a policy checks every hop), Google Books' two thumbnail hosts, BoardGameGeek's image
    host, Discogs' two. Asked for by `/add` (its results and review list are partials swapped into it),
    `/discover` once an author is looked up, and a series page showing a look-up. Nothing new is proxied.
  - **a connected household's covers**, which live on its own instance: `/feed`, `/recommendations` and a
    household's shelf and item pages name the origins of the connections whose covers they show, and no other.
  `cspSource()` reduces whatever it is given to an origin (`https://host[:port]`, or `https://*.host` for the
  archive's numbered servers), parsed by `URL`; anything else is dropped, so an address another instance sent can
  add only itself — never a keyword, a scheme, or a second directive.

A new need gets a new named function there, with its reason; a route never writes a header.

**What moved out of the pages.**

- The layout's two inline scripts → **`public/boot.js`**, the one script loaded without `defer`: it marks
  `<html class="js">`, applies the item table's hidden columns, and listens for `data-confirm` — all before the
  first paint and before a button can be pressed, as before. (The `tz` cookie of #69 was already in `app.js`.)
- The offline page's script → `public/offline.js`. Both joined `STATIC` in `public/sw.js` (`VERSION` 5).
- The display font's `<style>` (#96) → a stylesheet of its own, **`/fonts/<key>.<format>.css`**, linked after
  `app.css`. It is made from its address alone — the key, UUID-checked, and one of four formats — with no D1 or R2
  read, so it is public like the font, tells nothing by answering, and costs a page no D1 call. A day in the
  browser's cache.
- The two `onsubmit` attributes → a `submit` listener in `public/import.js`, which owns those forms.
- Bars — reading progress, a goal's fill and its pace tick, the year's month chart — are empty **`<svg>` elements
  sized by their `width`, `height` or `x` attribute** (`ProgressFill`, `PaceTick` in `src/views/components.tsx`)
  and painted by their class. An SVG attribute is not a style, so they are right in the first paint with no
  script. The margins became two classes, `.section-gap` and `.section-break`.
- htmx: `allowEval` and `includeIndicatorStyles` are off (the top of `public/app.js`). Nothing used `hx-on`, a
  `js:` value or an event filter, and nothing used its indicator classes; with them off it neither evaluates a
  string nor injects a `<style>`.

**What an author does instead of inline code** (also docs/conventions.md):

| Wanted | Do |
|---|---|
| a script on a page | a file in `public/`, `<script src="/name.js" defer>`; data in `data-*` attributes; before-paint code in `boot.js` |
| a handler | `addEventListener` in the script that owns the element; a confirmation is `data-confirm`, Print is `data-print` |
| a style | a class in `app.css`; a size per item is an SVG attribute (`ProgressFill`) or a `data-*` attribute a selector matches |
| a style from script | the CSSOM — `el.style.setProperty('--x', v)`, `el.style.left = …` — which the policy does not govern (`setAttribute('style', …)` it does) |
| an image from another origin | `cspAllowImages(c, [...])` in the route, with the reason |
| htmx behaviour | plain `hx-get`/`hx-post`, hidden inputs, a listener on `htmx:*` events |

**Held by tests, not by this page.** `test/csp.spec.ts`: the policy word for word; every kind of page crawled and
its markup checked against its own policy (so an `<img>` from an origin the route did not allow fails); each
allowance present on its pages and absent elsewhere; `_headers`; a share link's other pages (#113–#115) on a cache
miss and a hit, their feeds, and the cache's own redirects. Two files read the source as text, each with its own
ground and neither repeating the other, and each says what to do instead — the browser refuses these silently, so
no markup test would notice:

- `test/inline-handlers.spec.ts` — *can a string become script?* Every `on…=` handler however it is spelled, htmx's
  evaluating attributes (`hx-on`, a `js:` value, a trigger filter), unescaped markup (`dangerouslySetInnerHTML`,
  `hono/html`, `srcdoc`), and `eval`, `innerHTML` and handlers written by a browser script. Its allow-list is now
  empty of handlers and of unescaped markup: no constant `onsubmit`, no `dangerouslySetInnerHTML` site at all.
- `test/no-inline.spec.ts` — *the rest of what the policy refuses*: an inline `<script>` or `<style>`, a `style`
  attribute, a `javascript:` address in markup, a timer given a string, a style or `<script>` made from a browser
  script, a page script that isn't a same-origin path, and any file but the middleware (and the covers' and fonts'
  sandbox) writing the header or naming `'unsafe-inline'`, `'unsafe-eval'` or a nonce.

**Also sent.** `Permissions-Policy`: the camera and clipboard-write for this origin alone, and the features the app
never uses (microphone, geolocation, payment, USB, …) switched off. The `Cross-Origin-*` headers were already sent
by `secureHeaders()` and are unchanged, as are HSTS and the referrer policy.

**For a host.** Anything a proxy in front of the Worker injects into pages is now refused with everything else
inline or foreign: on a custom domain proxied by Cloudflare, switch off Rocket Loader, Email Address Obfuscation
and automatic Web Analytics injection for the library's hostname — a Configuration Rule matching `http.host` for the
first two, a Web Analytics rule for the third — so a household whose library is a subdomain keeps them on the rest of
its domain (a `workers.dev` address has none of them).

**Not done.** No `report-uri`/`report-to`: there is nowhere to send reports on a $0 budget, and a report would
carry a page's address. No Trusted Types (Chromium only; htmx assigns `innerHTML`). `data:` and `blob:` images
stay on every page rather than only where used: each is same-page data, and neither can run or send anything.
