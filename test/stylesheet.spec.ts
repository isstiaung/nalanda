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
});
