// The stylesheet's rules for a touch screen, loading and motion (ARCH.md §16 #137), held from here — they are each one
// line to break and nothing else would notice: a hover style outside its gate sticks to whatever was last tapped on a
// phone; a control revealed by app.js after the first paint pushes the page down as it loads.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createItem, createLibrary } from '../src/db/queries';
import { instanceA, sessionCookie } from './federation-helpers';

const stylesheet = async () => (await env.ASSETS.fetch('https://library.test/app.css')).text();

/** Every rule's selector and the @media conditions it sits inside, comments out. */
function rules(css: string): Array<{ selector: string; media: string[] }> {
  const out: Array<{ selector: string; media: string[] }> = [];
  const stack: string[] = [];
  let head = '';
  for (const ch of css.replace(/\/\*[\s\S]*?\*\//g, '')) {
    if (ch === '{') {
      const h = head.trim();
      if (!h.startsWith('@')) out.push({ selector: h, media: stack.filter((s) => s.startsWith('@media')) });
      stack.push(h);
      head = '';
    } else if (ch === '}') {
      stack.pop();
      head = '';
    } else if (ch === ';') head = '';
    else head += ch;
  }
  return out;
}

describe('a touch screen, loading and motion (§16 #137)', () => {
  it('styles :hover only where a pointer can hover', async () => {
    // what may name :hover outside the gate, each for its reason
    const outside = [
      '.skip-link:hover, .skip-link:focus', // shown only while focused: a tap never reaches it
      '.spine:hover, .spine:focus-visible', // inside prefers-reduced-motion: it only takes the lift away
      '.item-table tbody tr:hover > td:first-child, .item-table tbody tr:has(.bulk-pick:checked) > td:first-child', // only takes a rule away
    ];
    const loose = rules(await stylesheet())
      .filter((r) => r.selector.includes(':hover'))
      .filter((r) => !r.media.some((m) => /\(hover: hover\) and \(pointer: fine\)/.test(m) && !m.includes('not all')))
      .map((r) => r.selector.replace(/\s+/g, ' '))
      .filter((s) => !outside.includes(s));
    expect(loose).toEqual([]);
  });

  it('sizes the app to what a phone shows (dvh after vh), and never animates everything', async () => {
    const css = await stylesheet();
    expect(css).toMatch(/\.app \{[^}]*min-height: 100vh; min-height: 100dvh;/);
    expect(css).toMatch(/height: 100vh;\s*height: 100dvh;/); // the sidebar, the phone's drawer
    expect(css).not.toMatch(/transition:\s*all\b/);
    // all of it goes with prefers-reduced-motion
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\*, \*::before, \*::after \{ transition: none !important; animation: none !important; \}/);
  });

  it('lays out what only a script works from the first paint: needs-js, never `hidden` until app.js', async () => {
    const shelf = await createLibrary(env.DB, 'Books');
    await createItem(env.DB, { libraryId: shelf.id, title: 'One', mediaType: 'book', copies: 1 });
    const admin = await sessionCookie('admin');
    const plain = instanceA(env);
    for (const view of ['', '?view=grid']) {
      const page = await (await plain.get(`/libraries/${shelf.id}${view}`, admin)).text();
      const tools = [...page.matchAll(/<(?:input|label|button)[^>]*(?:data-bulk-all|data-pick-mode|class="bulk-all)[^>]*>/g)].map((m) => m[0]);
      expect(tools.length, view).toBeGreaterThan(0);
      for (const tag of tools) expect(tag, view).not.toMatch(/\shidden\b/);
      // each is marked, itself or by the label that holds it
      if (view) {
        expect(page).toContain('class="btn pick-mode needs-js"');
        expect(page).toContain('<label class="bulk-all needs-js">');
      } else expect(page).toMatch(/<input type="checkbox" data-bulk-all="[^"]*" aria-label="[^"]*" class="needs-js"\/>/);
    }
    expect(await stylesheet()).toContain('html:not(.js) .needs-js { display: none !important; }');
  });
});
