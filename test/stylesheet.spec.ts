// The stylesheet as a file: one hand-written app.css that several branches append to. A merge once dropped a
// closing brace and a whole section landed inside `@media print` — every rule in it silently off on a screen.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

const css = async () => (await (await env.ASSETS.fetch('http://assets/app.css')).text()).replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[{}]/g, ' '));

describe('app.css', () => {
  it('closes every block it opens, and never closes one it didn’t', async () => {
    let depth = 0;
    let lowest = 0;
    for (const ch of await css()) {
      if (ch === '{') depth++;
      else if (ch === '}') lowest = Math.min(lowest, --depth);
    }
    expect({ depth, lowest }).toEqual({ depth: 0, lowest: 0 });
  });

  it('starts every section at the top level: a heading comment is never inside a block', async () => {
    const raw = await (await env.ASSETS.fetch('http://assets/app.css')).text();
    const inside: string[] = [];
    let depth = 0;
    for (let i = 0; i < raw.length; i++) {
      if (raw.startsWith('/*', i)) {
        const end = raw.indexOf('*/', i + 2);
        const comment = raw.slice(i, end + 2);
        // a section heading is a comment that begins a line with the ledger's rule: "/* ── name"
        if (depth > 0 && /^\/\* ──/.test(comment) && (i === 0 || raw[i - 1] === '\n')) inside.push(comment.split('\n')[0]!.slice(0, 80));
        i = end + 1;
      } else if (raw[i] === '{') depth++;
      else if (raw[i] === '}') depth--;
    }
    expect(inside).toEqual([]);
  });
  // Each of these was a page a phone had to scroll sideways, or a control out of reach, found by looking (the UI
  // pass on the spine view, cards, palette, stocktake, /spin and a play's players): the rule that fixed it, pinned.
  it('lets a long tag, name or label wrap instead of widening the page', async () => {
    const sheet = await css();
    const rule = (selector: string) => sheet.match(new RegExp(`(?:^|\\n)\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? '';
    // a tag is one chip while it fits its line, and breaks inside the chip only when it can't
    expect(rule('.tag')).toMatch(/max-width: 100%;/);
    expect(rule('.tag')).toMatch(/overflow-wrap: anywhere;/);
    expect(rule('.tag')).not.toMatch(/white-space: nowrap/);
    // the tally's names wrap, as typed, so Wins is in sight with nothing to scroll
    expect(rule('.play-tally tbody th')).toMatch(/text-transform: none;[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/);
    // a phone's toolbar gives three views in a longer language a row of their own
    expect(sheet).toMatch(/@media \(max-width: 640px\) \{[\s\S]*?\.toolbar-end \{[^}]*flex-wrap: wrap;/);
    // a stocktake's sticky bar never covers what takes focus (WCAG 2.4.11), at either width
    expect(sheet.match(/html:has\(\.stocktake-bar\) \{ scroll-padding-top: calc\(var\(--stocktake-bar, [\d.]+rem\) \+ 0\.75rem\); \}/g)).toHaveLength(2);
    expect(rule('.stocktake-report .btn')).toMatch(/white-space: normal;/);
    // a spine's marks stand above it, so they never cost its title a letter
    expect(rule('.spine-marks')).toMatch(/position: absolute;[^}]*bottom: calc\(100% \+ 2px\);/);
  });
});
