import { describe, expect, it } from 'vitest';

// ARCH.md §16 #106: src/db/queries.ts is the public face of src/db/queries/. Vite's import.meta.glob, typed here:
// vite/client's declarations aren't resolvable from this project's root.
declare global {
  interface ImportMeta {
    glob(pattern: string | string[], options: { query: string; import: string; eager: true }): Record<string, unknown>;
  }
}

const sources = import.meta.glob(['../src/**/*.{ts,tsx}', './**/*.ts'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const modules = Object.keys(sources).filter((file) => file.startsWith('../src/db/queries/'));
const barrel = sources['../src/db/queries.ts']!;

describe('src/db/queries/', () => {
  it('is imported only inside src/db: everything else goes through queries.ts', () => {
    expect(modules.length).toBeGreaterThan(10);
    const found = Object.entries(sources)
      .filter(([file]) => !file.startsWith('../src/db/'))
      .filter(([, source]) => /from\s+'[^']*db\/queries\/|import\(\s*'[^']*db\/queries\//.test(source))
      .map(([file]) => file);
    expect(found).toEqual([]);
  });

  it('has queries.ts hold no statement of its own, only the modules’ names', () => {
    const rest = barrel.replace(/^\/\/.*$/gm, '').replace(/export \{[^}]*\} from '\.\/queries\/\w+';/g, '').trim();
    expect(rest).toBe('');
  });

  it('keeps core.ts free of its siblings, so a constant read at load time always exists', () => {
    expect(sources['../src/db/queries/core.ts']).not.toMatch(/from\s+'\.\//);
  });
});
