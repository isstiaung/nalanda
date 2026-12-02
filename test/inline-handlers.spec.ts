// Nothing typed by a person or sent by another instance may reach an inline event handler. hono/jsx escapes
// a quote to &#39; inside an attribute, but the browser decodes that back into a quote before it runs the
// handler — so a shelf named  x'); alert(1); ('  used to run as script for the admin who pressed Delete.
// Confirmation text now travels in data-confirm, read by one static listener (public/boot.js).
//
// This file owns one question: can a STRING become SCRIPT? Event-handler attributes however they are spelled, the
// htmx attributes that evaluate their value, markup that skips escaping (the raw-HTML prop, hono/html, a framed
// document), and what a browser script writes into the page (raw markup, eval, a handler set as text). Since the
// Content-Security-Policy (ARCH.md §16 #118) there is no exception left: no handler is written out at all, and no
// markup is unescaped anywhere. Its twin, test/no-inline.spec.ts, owns what else that policy refuses and this file
// never looks at: inline script and style elements, style attributes, script-scheme addresses, string timers, and
// who may set the header. Neither repeats the other.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createConnection } from '../src/db/federation';
import { createLibrary, createShare, createUser } from '../src/db/queries';
import type { Bindings } from '../src/env';
import { SESSION_COOKIE } from '../src/lib/auth';
import { sessionTokenFor } from './session-helpers';
import { newShareToken } from '../src/lib/share';
import app from '../src/index';
import { makeKeys, setUpA } from './federation-helpers';

// Vite's import.meta.glob, typed here: vite/client's declarations aren't resolvable from this project's root.
declare global {
  interface ImportMeta {
    glob(pattern: string, options: { query: string; import: string; eager: true }): Record<string, unknown>;
  }
}

// Every source file, as text, at build time — so this guard also catches handlers on pages the rendered
// checks below don't visit.
const sources = import.meta.glob('../src/**/*.{ts,tsx}', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
// and the browser's own scripts (never public/vendor/): what they write into the page is held to the same rule
const scripts = import.meta.glob('../public/*.js', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/**
 * Names that begin "on" and are no event handler: components' props, a column option, a variable, a few English words
 * as object keys. Each is named, so a new one is looked at by whoever adds it — a list of the events to refuse (submit,
 * click, change…) let `onerror`, `ondblclick` and camelCase `onClick` through, which hono/jsx renders as handlers all
 * the same.
 */
const NOT_HANDLERS = new Set(['onLoanIds', 'onLoan', 'onShares', 'onDelete', 'onOurItem', 'onTheirItem', 'onePerson', 'only', 'one', 'ones', 'once']);

/**
 * The inline handlers a page may carry as a constant: none. The import forms' `return false` went to a listener in
 * public/import.js with the Content-Security-Policy (§16 #118), which refuses every handler attribute, constant or not.
 */
const CONSTANT_HANDLERS = new Set<string>();

/** What to do instead, said with every failure: the browser refuses these silently, so the test must say it. */
const INSTEAD =
  'No page may carry an inline handler or unescaped markup: the Content-Security-Policy refuses handlers silently (ARCH.md §16 #118). ' +
  'Listen from the script that owns the element (addEventListener in a file under public/); a confirmation is a data-confirm attribute (public/boot.js), ' +
  'a Print button data-print; htmx gets plain hx-get/hx-post and hidden inputs — it runs with allowEval off; render JSX, never raw HTML. ' +
  'See docs/conventions.md, "No inline code".';

/**
 * What in a source file could run a string as script: `why: text` for each. The whole file at once — an attribute and
 * its value can sit on separate lines — and by shape, so it is told apart from nothing: a comment that spells a handler
 * out is refused too, and is reworded.
 */
export function scriptSinks(text: string): string[] {
  const found: string[] = [];
  const all = (re: RegExp) => [...text.matchAll(re)];
  // on<anything>={…} as an attribute, in any case: every one runs its value as script
  for (const m of all(/(?<![\w$.-])(on[A-Za-z]+)\s*=\s*\{/g)) if (!NOT_HANDLERS.has(m[1]!)) found.push(`a handler built from an expression: ${m[0]}`);
  // on<anything>="…" written out: only the constant
  for (const m of all(/(?<![\w$.-])(on[A-Za-z]+)\s*=\s*(["'`])([\s\S]*?)\2/g)) {
    if (!NOT_HANDLERS.has(m[1]!) && !CONSTANT_HANDLERS.has(m[3]!)) found.push(`an inline handler: ${m[0]}`);
  }
  // { onsubmit: … } or { 'onclick': … }: a handler by way of a spread
  for (const m of all(/(?<![\w$.-])['"]?(on[A-Za-z]+)['"]?\??\s*:/g)) if (!NOT_HANDLERS.has(m[1]!)) found.push(`a handler as an object's key: ${m[0]}`);
  // htmx evaluates these: hx-on always, hx-vals/hx-vars/hx-headers from "js:", an hx-trigger's [filter]
  for (const m of all(/hx-on\b[\w:-]*|hx-(?:vals|vars|headers)\b/g)) found.push(`an htmx attribute that runs script: ${m[0]}`);
  for (const m of all(/hx-trigger['"]?\s*(?:=\s*\{|:)/g)) found.push(`an hx-trigger built from an expression: ${m[0]}`);
  for (const m of all(/hx-trigger\s*=\s*(["'])([^"']*\[[^"']*)\1/g)) found.push(`an hx-trigger with a filter htmx evaluates: ${m[0]}`);
  // markup that is not escaped, a document in an attribute, a submit target that is a URL
  for (const m of all(/\bsrcdoc\b|\bformaction\b|['"]hono\/html['"]/gi)) found.push(`unescaped or scripted markup: ${m[0]}`);
  return found;
}

/** What in a browser script could run a string as script, or write unescaped markup into the page. */
export function scriptWrites(text: string): string[] {
  const found: string[] = [];
  const all = (re: RegExp) => [...text.matchAll(re)];
  for (const m of all(/setAttribute\(\s*['"`]on\w*/gi)) found.push(`a handler set as an attribute: ${m[0]}`);
  for (const m of all(/\.on[a-z]+\s*=\s*['"`]/g)) found.push(`a handler set as a string: ${m[0]}`);
  for (const m of all(/\beval\s*\(|\bnew\s+Function\b|\bdocument\.write\w*\s*\(|javascript:/g)) found.push(`a string run as script: ${m[0]}`);
  for (const m of all(/\.(?:innerHTML|outerHTML)\s*\+?=|\binsertAdjacentHTML\s*\(|\bcreateContextualFragment\s*\(/g)) found.push(`markup written unescaped: ${m[0]}`);
  return found;
}

const named = (files: Record<string, string>, find: (text: string) => string[]) =>
  Object.entries(files).flatMap(([file, text]) => find(text).map((what) => `${file.replace('../', '')} — ${what}`));

describe('inline event handlers', () => {
  it('are never built from an expression anywhere in src/', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(20); // the glob really found the source tree
    expect(named(sources, scriptSinks), INSTEAD).toEqual([]);
  });

  it('are never written out either — not even a constant: the two import forms are held by a listener now', () => {
    const written = Object.entries(sources).flatMap(([file, text]) => [...text.matchAll(/\bon[a-z]+="[^"]*"/g)].map((m) => `${file.replace('../', '')} ${m[0]}`));
    expect(written, INSTEAD).toEqual([]);
  });

  it('have no way round them: no markup is unescaped anywhere, and no script writes any but two', () => {
    const raw = Object.entries(sources).flatMap(([file, text]) => [...text.matchAll(/dangerouslySetInnerHTML/g)].map(() => file.replace('../', '')));
    // none: the layout's two scripts are public/boot.js and the display font's rule a stylesheet of its own (§16 #118)
    expect(raw, INSTEAD).toEqual([]);
    expect(Object.keys(scripts).length).toBeGreaterThan(8); // the glob really found the scripts
    // each parses this server's own escaped partial into a <template>, and nothing else
    expect(named(scripts, scriptWrites)).toEqual([
      'public/scan-review.js — markup written unescaped: .innerHTML =',
      'public/stocktake.js — markup written unescaped: .innerHTML =',
    ]);
  });

  // Each of the first eighteen passed the guard while it was a list of ten events, read a line at a time, over src/
  // alone; hono/jsx renders every one as an attribute the browser, or htmx, runs.
  it('are found however they are spelled', () => {
    for (const hidden of [
      "<img src={cover} onerror={`report('${name}')`} />",
      "<td ondblclick={`edit('${name}')`}>",
      "<button onClick={`go('${name}')`}>",
      "<form onsubmit=\n  {`return confirm('${name}')`}>",
      "<form {...{ onsubmit: `return confirm('${name}')` }} />",
      "<form {...{ 'onsubmit': `return confirm('${name}')` }} />",
      '<form onsubmit="return confirm(\'Delete?\')">',
      '<form onsubmit="return false" id="import-form">', // a constant was allowed until §16 #118; the policy refuses it too
      "<div hx-on:click={`go('${name}')`}>",
      "<div hx-on--after-swap={`go('${name}')`}>",
      "<div {...{ 'hx-on:click': `go('${name}')` }}>",
      '<form hx-vals={`js:{a: ${name}}`}>',
      "<form hx-headers='js:{a: 1}'>",
      '<input hx-trigger={`keyup[${name}]`} />',
      '<input hx-trigger="keyup[ctrlKey&&alert(1)]" />',
      "<div {...{ 'hx-trigger': `keyup[${name}]` }}>",
      '<iframe srcdoc={stored} />',
      '<button formaction={stored}>',
      "import { raw } from 'hono/html';",
    ]) {
      expect(scriptSinks(hidden), hidden).not.toEqual([]);
    }
    for (const fine of [
      '<ItemTable items={items} onLoanIds={onLoanIds} />',
      'const view = { onShares: true, once: 1, only: 2 };',
      '<input hx-get="/palette" hx-trigger="input delay:200ms" />',
      '<form hx-post={`/pair/scan/status?r=${request}`} hx-trigger="every 2s" hx-swap="outerHTML">',
      "references(() => users.id, { onDelete: 'cascade' })",
    ]) {
      expect(scriptSinks(fine), fine).toEqual([]);
    }
    for (const hidden of ["el.setAttribute('onclick', text)", 'el.onclick = "go()"', 'list.innerHTML = html', 'list.innerHTML += html', "el.insertAdjacentHTML('beforeend', html)", 'eval(text)', "a.href = 'javascript:void 0'"]) {
      expect(scriptWrites(hidden), hidden).not.toEqual([]);
    }
    for (const fine of ['request.onsuccess = function () {}', "htmx.ajax('GET', url, { target: '#scan-results', swap: 'innerHTML' })", 'el.textContent = text']) {
      expect(scriptWrites(fine), fine).toEqual([]);
    }
  });
});

const HOSTILE = "x'); window.__pwned=1; ('";

async function get(path: string, userId: number, bindings: Bindings = env) {
  const token = await sessionTokenFor(userId);
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`http://nalanda.test${path}`, { headers: { cookie: `${SESSION_COOKIE}=${token}` } }), bindings, ctx);
  await waitOnExecutionContext(ctx);
  return res.text();
}

/** Every inline handler attribute on the page, decoded the way a browser would before running it. */
function handlers(html: string): string[] {
  // in any case: HTML reads onClick= as onclick=
  return [...html.matchAll(/\son[a-z]+="([^"]*)"/gi)].map((m) => m[1]!.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
}

describe('names that reach a confirmation prompt', () => {
  it('stay out of every handler, and arrive as inert data-confirm text', async () => {
    const admin = await createUser(env.DB, { username: 'admin', passwordHash: 'pbkdf2$1$x$y', role: 'admin', mustChangePassword: false });
    await createUser(env.DB, { username: `member${HOSTILE}`, passwordHash: 'pbkdf2$1$x$y', role: 'member', mustChangePassword: false });
    const shelf = await createLibrary(env.DB, `Shelf ${HOSTILE}`);
    await createShare(env.DB, { token: newShareToken(), name: `Share ${HOSTILE}`, libraryId: shelf.id });

    for (const path of [`/libraries/${shelf.id}`, '/shares', '/settings/users']) {
      const html = await get(path, admin.id);
      expect(handlers(html).filter((h) => h.includes('__pwned')), path).toEqual([]);
      expect(html, path).toContain('data-confirm=');
      expect(html, path).toContain('__pwned'); // the name is still shown in the prompt, as text
    }
  });

  it('on /connections, where a name comes from another instance: Disconnect confirms through data-confirm', async () => {
    const admin = await createUser(env.DB, { username: 'admin', passwordHash: 'pbkdf2$1$x$y', role: 'admin', mustChangePassword: false });
    await setUpA();
    await createConnection(env.DB, {
      baseUrl: 'https://peer-hostile.example',
      householdName: `Library ${HOSTILE}`,
      publicKey: JSON.stringify((await makeKeys()).publicJwk),
      status: 'active',
    });
    const fed = { ...env, FEDERATION_PRIVATE_KEY: (await makeKeys()).secret } as Bindings;
    const html = await get('/connections', admin.id, fed);
    expect(handlers(html)).toEqual([]); // no inline handler on the page at all
    expect(html).toContain('data-confirm="Disconnect from this library?');
    expect(html).toContain('__pwned'); // the household's name is still on the page, as text
  });
});
