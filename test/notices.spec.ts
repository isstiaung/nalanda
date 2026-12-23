// What this repository says about other people's work (THIRD-PARTY.md) and its own (LICENSE), held to what it ships.
import { describe, expect, it } from 'vitest';
import lock from '../package-lock.json';
import notices from '../THIRD-PARTY.md?raw';
import licence from '../LICENSE?raw';

type Locked = { dev?: boolean; devOptional?: boolean; license?: string };
/** Every package the Worker's bundle can hold: in the lockfile, and not there for development alone. */
const shipped = Object.entries(lock.packages as Record<string, Locked>)
  .filter(([path, entry]) => path.startsWith('node_modules/') && !entry.dev && !entry.devOptional)
  .map(([path, entry]) => ({ name: path.replace(/^.*node_modules\//, ''), license: entry.license ?? '' }));

describe('third-party notices', () => {
  it('name every package that reaches the Worker', () => {
    expect(shipped.length).toBeGreaterThanOrEqual(3);
    expect(shipped.filter((p) => !notices.includes(`\`${p.name}\``)).map((p) => p.name)).toEqual([]);
  });

  it('ship nothing under a licence this file has not accepted', () => {
    // a new licence family is a decision, not a version bump: read it, then add it here and to THIRD-PARTY.md
    const accepted = ['MIT', 'Apache-2.0'];
    expect(shipped.filter((p) => !accepted.includes(p.license)).map((p) => `${p.name}: ${p.license || 'none stated'}`)).toEqual([]);
  });
});

describe('the licence', () => {
  it('is MIT, in the owner’s chosen wording, which shares the copyright with contributors', () => {
    expect(licence.startsWith('MIT License\n')).toBe(true);
    expect(licence).toMatch(/^Copyright \(c\) \d{4} Sainath \(@isstiaung\) and contributors$/m);
  });
});
