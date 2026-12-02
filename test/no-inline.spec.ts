// No inline code, anywhere (ARCH.md §16 #118). Every page is served with a Content-Security-Policy that refuses an
// inline <script>, an inline <style>, a style="" or on…="" attribute, a javascript: address, and eval in any form
// (src/lib/csp.ts). The browser enforces that silently: a button that does nothing, a bar with no width, a page whose
// script never ran — and no test of the markup notices. So the source itself is held here: every file under src/ and
// every script and page of our own in public/, as text, so that a feature which adds one fails in CI with what to do
// instead, before a browser ever refuses it. test/csp.spec.ts is the other half: the pages as served.
//
// Two files read the source, and each owns its own ground. test/inline-handlers.spec.ts owns "can a string become
// script": every on…= handler however spelled, htmx's evaluating attributes (hx-on, js: values, trigger filters),
// unescaped markup (dangerouslySetInnerHTML, hono/html, srcdoc), and eval, innerHTML and handlers written from a
// browser script. THIS file owns the rest of what the policy refuses, which that one never looks at: inline <script>
// and <style> elements, style attributes, javascript: addresses in markup, a timer given a string, a style or a
// <script> made from a browser script, where a page's scripts come from, and who may set the header.
import { describe, expect, it } from 'vitest';

declare global {
  interface ImportMeta {
    glob(pattern: string | string[], options: { query: string; import: string; eager: true }): Record<string, unknown>;
  }
}

/** The Worker's source: views, routes and whatever builds markup as a string. */
const SRC = import.meta.glob('../src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
/** Our own scripts — public/vendor/ is other people's, pinned and checked in the browser, not here. */
const SCRIPTS = import.meta.glob('../public/*.js', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
/** The pages the Worker doesn't render (offline.html). */
const PAGES = import.meta.glob('../public/*.html', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

type Rule = { what: string; pattern: RegExp; instead: string };

const HOW = 'See docs/conventions.md, "No inline code" (ARCH.md §16 #118).';

/** What markup — JSX, or HTML built as a string — must never hold. */
const MARKUP: Rule[] = [
  {
    what: 'an inline <script> (a script tag with a body, or without a src)',
    pattern: /<script\b(?![^>]*\ssrc=)[^>]*>|<script\b[^>]*>\s*[^<\s{]|<script\b[^>]*>\s*\{(?!\/\*)/i,
    instead: 'put the code in a file under public/ and load it with <script src="/name.js" defer></script>; what must run before first paint goes in public/boot.js. Pass data to it in data-* attributes.',
  },
  {
    what: 'an inline <style>',
    pattern: /<style\b/i,
    instead: 'add the rules to public/app.css. A value that differs per item is an SVG attribute (ProgressFill in src/views/components.tsx), a data-* attribute matched by a selector, or a custom property a script sets with el.style.setProperty().',
  },
  {
    what: 'a style attribute',
    pattern: /[\s"'`]style=["'`{]/,
    instead: 'use a class in public/app.css (.section-gap, .section-break for spacing); for a size that is a number per item, ProgressFill or an SVG attribute; from a script, el.style.setProperty() — the CSSOM is allowed, the attribute is not.',
  },
  {
    what: 'a javascript: address',
    pattern: /["'`]\s*javascript:/i,
    instead: 'use a <button type="button"> and a listener, or a real href.',
  },
];

/** What a script of ours must never do: each is refused by `script-src 'self'` or `style-src 'self'`. */
const SCRIPT: Rule[] = [
  {
    what: 'a timer given a string, or Function called with one',
    pattern: /\bFunction\s*\(\s*["'`]|\bset(?:Timeout|Interval)\s*\(\s*["'`]|\bexecScript\b/,
    instead: 'pass a function. No page allows eval — only WebAssembly, and only on the scanner’s pages.',
  },
  {
    what: 'a style written as an attribute or an element from script (setAttribute, an HTML string, a <style>)',
    pattern: /setAttribute\s*\(\s*["'`]style["'`]|[\s"'`]style=\\?["'`]|<style\b|createElement\s*\(\s*["'`]style["'`]\)/i,
    instead: 'set styles through the CSSOM — el.style.setProperty("--name", value), el.style.left = … — or toggle a class or a data-* attribute that public/app.css matches.',
  },
  {
    what: 'a <script> element made from script',
    pattern: /createElement\s*\(\s*["'`]script["'`]\)|<script\b/i,
    instead: 'load the file with a <script src> tag in the page that needs it, or import() a same-origin module (as scanner.js loads ZXing).',
  },
];

/**
 * A file without its comments — they describe what is forbidden, in the words that are forbidden. Block comments
 * (JSX's {/* … *\/} among them) go whole — where one could start, which is not inside a path such as '/covers/*' — and
 * a line comment goes from its `//`, unless that follows a colon or a quote (an address: https://…, '//host').
 */
function code(text: string): string {
  return text
    .replace(/(^|[\s{(;,=>])\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/<!--[\s\S]*?-->/g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function offenders(files: Record<string, string>, rules: Rule[]): string[] {
  return Object.entries(files).flatMap(([file, text]) =>
    code(text)
      .split('\n')
      .flatMap((line, i) =>
        rules
          .filter((rule) => rule.pattern.test(line))
          .map((rule) => `${file.replace('../', '')}:${i + 1} has ${rule.what} — the page's Content-Security-Policy refuses it, silently. Instead: ${rule.instead} ${HOW}`),
      ),
  );
}

describe('no inline code in the source', () => {
  it('found the source it means to read', () => {
    expect(Object.keys(SRC).length).toBeGreaterThan(100);
    expect(Object.keys(SRC).some((f) => f.endsWith('/views/layout.tsx'))).toBe(true);
    expect(Object.keys(SCRIPTS).map((f) => f.replace('../public/', '')).sort()).toEqual(expect.arrayContaining(['app.js', 'boot.js', 'import.js', 'offline.js', 'scanner.js', 'sw.js']));
    expect(Object.keys(PAGES)).toEqual(['../public/offline.html']);
  });

  it('src/ builds no inline <script> or <style>, no style attribute and no javascript: address', () => {
    expect(offenders(SRC, MARKUP)).toEqual([]);
  });

  it('public/*.html — the pages the Worker doesn’t render — hold none either', () => {
    expect(offenders(PAGES, MARKUP)).toEqual([]);
  });

  it('public/*.js never gives a timer a string, and never writes a style or a script into the page', () => {
    expect(offenders(SCRIPTS, [...SCRIPT])).toEqual([]);
  });

  it('only the middleware sets the policy: no route writes the header, so none can loosen it out of sight', () => {
    const writers = Object.entries(SRC)
      .filter(([, text]) => /content-security-policy/i.test(code(text)))
      .map(([file]) => file.replace('../src/', ''))
      .sort();
    // index.ts: the one middleware. covers.ts and fonts.ts: the sandbox an image or a font is served with, tighter than a page's.
    const how =
      'Only the middleware in src/index.ts sets Content-Security-Policy. To let one page load something more, call cspAllowWasm(c) or ' +
      'cspAllowImages(c, origins) in its route — or add a new named allowance to src/lib/csp.ts, with its reason and a test in test/csp.spec.ts. ' +
      `Never 'unsafe-inline', 'unsafe-eval' or a nonce (share pages are cached). ${HOW}`;
    expect(writers, how).toEqual(['index.ts', 'lib/covers.ts', 'lib/fonts.ts']);
    for (const [file, text] of Object.entries(SRC)) {
      expect(/'unsafe-inline'|'unsafe-eval'|'unsafe-hashes'|'nonce-/.test(code(text)) && !file.endsWith('lib/covers.ts'), `${file}: ${how}`).toBe(false);
    }
  });

  it('every script a page loads is a file of this origin, by path', () => {
    const loads = Object.entries({ ...SRC, ...PAGES }).flatMap(([file, text]) => [...code(text).matchAll(/<script\b[^>]*\ssrc=(?:"([^"]*)"|\{([^}]*)\})/g)].map((m) => ({ file, src: m[1] ?? m[2]! })));
    expect(loads.length).toBeGreaterThan(10);
    expect(loads.filter((l) => !/^\/[a-z0-9/._-]+\.js$/.test(l.src))).toEqual([]);
  });
});

// The guards above are patterns, and a pattern that matches nothing passes for ever. Each is held to what it is for.
describe('the guard itself', () => {
  const caught = (rules: Rule[], line: string) => offenders({ '../src/x.tsx': line }, rules).length > 0;

  it('catches each thing the policy refuses in markup', () => {
    for (const line of [
      '<script>go()</script>',
      '<script src="/a.js">go()</script>',
      '<script type="module">',
      '<script src="/a.js">{code}</script>',
      '<style>{css}</style>',
      '<div class="bar" style={`width:${n}%`} />',
      '<section style="margin-top:2rem">',
      "'<p style=\"color:red\">'",
      '<a href="javascript:void(0)">',
      "<a href={'javascript:' + x}>",
    ]) {
      expect(caught(MARKUP, line), line).toBe(true);
    }
  });

  it('lets through what the pages are made of', () => {
    for (const line of [
      '<script src="/app.js" defer></script>',
      '<script src="/boot.js"></script>',
      '{palette ? <script src="/palette.js" defer></script> : null}',
      '<link rel="stylesheet" href="/app.css" />',
      '<svg class="progress-fill" width={percentOf(percent)} aria-hidden="true" focusable="false" />',
      '<form method="post" action="/shares" data-confirm={t("x")}>',
      '<input hx-trigger="input delay:200ms" hx-get="/palette" />',
      '<div hx-trigger="every 2s" hx-swap="outerHTML">',
      '<Row once={true} only="x" online={false} />',
      'const style = styles[0]; // a style attribute would be refused',
      '{/* never an inline <script> or onsubmit="…" here */}',
      "const url = 'https://example.org/a'; // javascript: is refused by checkPurchaseLink",
    ]) {
      expect(caught(MARKUP, line), line).toBe(false);
    }
  });

  it('catches each thing the policy refuses in a script, and lets the CSSOM through', () => {
    for (const line of [
      "setTimeout('go()', 10)",
      "const f = Function('return 1');",
      'setInterval("tick()", 1000)',
      "el.setAttribute('style', 'left:0')",
      "box.innerHTML = '<b style=\"color:red\">x</b>';",
      "const s = document.createElement('style');",
      "document.head.appendChild(document.createElement('script'));",
    ]) {
      expect(caught(SCRIPT, line), line).toBe(true);
    }
    for (const line of [
      "el.style.setProperty('--spine-bg', '#' + hex(p.bg));",
      "menu.style.left = 'auto';",
      'timers.set(form, setTimeout(() => release(form), PLAIN_WAIT));',
      "const zxing = await import('/vendor/zxing/reader/index.js');",
      'template.innerHTML = html; // our own server’s answer',
      "el.setAttribute('data-spine-colour', 'cover');",
      'img.onload = function () {};',
    ]) {
      expect(caught(SCRIPT, line), line).toBe(false);
    }
  });
});
