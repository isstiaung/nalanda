// What a deploy runs against (ARCH.md §16 #24, #101): this repository's config, with no database id; D1_DATABASE_ID; a
// household's fork, whose database is found by name, on its library's branch — and the one secret the example asks for.
import { describe, expect, it } from 'vitest';
import { branchProblem, chooseDatabaseId, configuredDatabase, findDatabase, PLACEHOLDER_ID, withDatabaseId } from '../scripts/database-id.mjs';
import { devAddresses, withoutDevAddresses } from '../scripts/deploy-addresses.mjs';
import { checkResult, deployProblem, publishable, remoteRefs, repositoryOf, settledCheck } from '../scripts/deploy-guard.mjs';
import wrangler from '../wrangler.jsonc?raw';
import devVarsExample from '../.dev.vars.example?raw';

const REAL = '0f3c5a1e-8b2d-4c6f-9a7e-1d2b3c4d5e6f';
// The config as this repository keeps it — no database_id — and as a deploy resolves it, with a real one written in.
const resolvedCopy = withDatabaseId(wrangler, REAL)!;

describe('this repository’s config', () => {
  it('names no Cloudflare resource: no database_id, and the all-zero placeholder only as the id local dev keys by', () => {
    expect(configuredDatabase(wrangler)).toEqual({ id: '', name: 'nalanda', hasIdField: false });
    expect(wrangler).not.toMatch(/"database_id"\s*:/);
    expect(wrangler).toContain(`"preview_database_id": "${PLACEHOLDER_ID}"`);
  });

  it('runs the build hook before every deploy, so Cloudflare’s own deploy command migrates a fork', () => {
    expect(wrangler).toContain('"build": { "command": "node scripts/workers-build.mjs" }');
  });
});

describe('the database a deploy means', () => {
  it('is D1_DATABASE_ID when set — this repository’s own deploys', () => {
    expect(chooseDatabaseId(` ${REAL} `, wrangler)).toEqual({ id: REAL, from: 'env' });
  });

  it('is a database_id written into the config, when one is; otherwise none here — a fork’s is found by name', () => {
    expect(chooseDatabaseId(undefined, resolvedCopy)).toEqual({ id: REAL, from: 'config' });
    expect(chooseDatabaseId('', wrangler)).toEqual({ error: 'no-id' });
  });

  it('refuses a D1_DATABASE_ID that isn’t a UUID, or is the placeholder, rather than falling back', () => {
    expect(chooseDatabaseId('not-an-id', wrangler).error).toContain('not a UUID');
    expect(chooseDatabaseId(PLACEHOLDER_ID, wrangler).error).toContain('placeholder');
  });

  it('writes the id in after database_name, or over the one there — the preview id untouched', () => {
    expect(resolvedCopy).toContain(`"database_name": "nalanda",\n      "database_id": "${REAL}",\n      "preview_database_id": "${PLACEHOLDER_ID}"`);
    expect(withDatabaseId(resolvedCopy, REAL)).toBe(resolvedCopy);
    expect(configuredDatabase(withDatabaseId(resolvedCopy, '11111111-2222-4333-8444-555555555555')!).id).toBe('11111111-2222-4333-8444-555555555555');
    expect(withDatabaseId('{ "name": "x" }', REAL)).toBeNull();
  });
});

describe('the workers.dev and preview addresses (§16 #136)', () => {
  it('are left alone unless WORKERS_DEV is off — and any other value stops the deploy rather than leaving them on', () => {
    expect(devAddresses(undefined)).toEqual({ off: false });
    expect(devAddresses('  ')).toEqual({ off: false });
    expect(devAddresses(' OFF ')).toEqual({ off: true });
    for (const typo of ['false', '0', 'no', 'on', 'of']) expect(devAddresses(typo).error, typo).toContain('the one value it takes is `off`');
  });

  it('are named nowhere in this repository’s config: a household without a domain has only the workers.dev address', () => {
    expect(wrangler).not.toMatch(/"workers_dev"|"preview_urls"/);
  });

  it('are both switched off in the deploy’s copy of the config, after its name, and nothing else changes', () => {
    const off = withoutDevAddresses(resolvedCopy)!;
    expect(off).toContain('"name": "nalanda",\n  "preview_urls": false,\n  "workers_dev": false,\n');
    expect(off.replace('  "preview_urls": false,\n  "workers_dev": false,\n', '')).toBe(resolvedCopy);
    expect(withoutDevAddresses(off)).toBe(off);
  });

  it('are switched off over a value the config already had, and not at all in a config with no name to follow', () => {
    const on = '{\n  "name": "x",\n  "workers_dev": true,\n  "main": "a.ts"\n}';
    expect(withoutDevAddresses(on)).toBe('{\n  "name": "x",\n  "preview_urls": false,\n  "workers_dev": false,\n  "main": "a.ts"\n}');
    expect(withoutDevAddresses('{ "main": "a.ts" }')).toBeNull();
  });
});

describe('the branch a fork’s library runs', () => {
  it('is main, or NALANDA_BRANCH — any other build is refused with what to set', () => {
    expect(branchProblem({ WORKERS_CI_BRANCH: 'main' })).toBe('');
    expect(branchProblem({ WORKERS_CI_BRANCH: 'feat/x', NALANDA_BRANCH: 'feat/x' })).toBe('');
    expect(branchProblem({ WORKERS_CI_BRANCH: 'main', NALANDA_BRANCH: 'feat/x' })).toContain('a library runs `feat/x`');
    expect(branchProblem({ WORKERS_CI_BRANCH: 'some-feature' })).toContain('a library runs `main`');
    expect(branchProblem({})).toContain('an unknown branch');
  });
});

describe('a fork’s database, found by name', () => {
  const listed = [
    { uuid: '11111111-2222-4333-8444-555555555555', name: 'nalanda', created_at: '2026-10-03' },
    { uuid: '66666666-7777-4888-8999-000000000000', name: 'something-else' },
  ];

  it('is the one database the config names in `wrangler d1 list`’s answer', () => {
    expect(findDatabase(listed, configuredDatabase(wrangler).name)).toBe('11111111-2222-4333-8444-555555555555');
  });

  it('is none when there is no such database — the first deploy creates it — or the answer isn’t a list', () => {
    expect(findDatabase([listed[1]], 'nalanda')).toBe('');
    expect(findDatabase([], 'nalanda')).toBe('');
    expect(findDatabase({ error: 'not logged in' }, 'nalanda')).toBe('');
    expect(findDatabase([{ name: 'nalanda', uuid: 'not-a-uuid' }], 'nalanda')).toBe('');
  });
});

describe('the example secrets', () => {
  it('carry no value for SESSION_SECRET to accept as it stands — the optional tokens stay commented out', () => {
    const set = devVarsExample
      .split('\n')
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => line.split('=') as [string, string]);
    expect(set).toEqual([['SESSION_SECRET', '']]);
  });
});

describe('what may go live from a machine set up to deploy (§16 #133)', () => {
  const MAIN = 'a'.repeat(40);
  const RELEASE = 'b'.repeat(40);
  const refs = remoteRefs(
    [`${MAIN}\trefs/heads/main`, `${'c'.repeat(40)}\trefs/tags/v1.14.0`, `${RELEASE}\trefs/tags/v1.14.0^{}`, `${'d'.repeat(40)}\trefs/tags/vendor-test`, ''].join('\n'),
  );
  const run = (over: object = {}) => ({ name: 'check', app: { slug: 'github-actions' }, status: 'completed', conclusion: 'success', started_at: '2026-12-07T13:27:00Z', ...over });
  const LATER = '2026-12-21T10:34:49Z';
  const ready = { changes: '', head: MAIN, refs, check: 'passed' as const };

  it('reads main and the release tags as the commits they point at, and no other tag', () => {
    expect(refs).toEqual({ main: MAIN, tags: { 'v1.14.0': RELEASE } });
    expect(remoteRefs('')).toEqual({ main: '', tags: {} });
  });

  it('knows the repository from an https or ssh remote, and only GitHub’s', () => {
    for (const url of ['https://github.com/isstiaung/nalanda.git', 'https://github.com/isstiaung/nalanda', 'git@github.com:isstiaung/nalanda.git\n', 'ssh://git@github.com/isstiaung/nalanda']) {
      expect(repositoryOf(url)).toBe('isstiaung/nalanda');
    }
    for (const url of ['', undefined, '/srv/nalanda.git', 'https://github.com.example/isstiaung/nalanda', 'https://example.com/github.com/isstiaung/nalanda']) expect(repositoryOf(url)).toBe('');
  });

  it('lets the latest main or a release go, with nothing uncommitted and its checks passed', () => {
    expect(deployProblem(ready)).toBe('');
    expect(deployProblem({ ...ready, head: RELEASE })).toBe('');
    expect([publishable(MAIN, refs), publishable(RELEASE, refs), publishable('e'.repeat(40), refs)]).toEqual(['main', 'v1.14.0', '']);
  });

  it('refuses edits, files git doesn’t know, any other commit, and checks that failed, are running or aren’t there', () => {
    expect(deployProblem({ ...ready, changes: ' M src/index.ts\n?? public/new.js\n' })).toContain('?? public/new.js');
    expect(deployProblem({ ...ready, head: 'e'.repeat(40) })).toContain('neither the latest main');
    expect(deployProblem({ ...ready, head: '', refs: remoteRefs('') })).toContain('neither the latest main');
    expect(deployProblem({ ...ready, check: 'failed' })).toContain('failed');
    expect(deployProblem({ ...ready, check: 'running' })).toContain('still running');
    expect(deployProblem({ ...ready, check: 'missing' })).toContain('GitHub didn');
  });

  it('takes the pull request’s answer for an identical merge still being checked, never over a failure', () => {
    expect([settledCheck('running', 'passed'), settledCheck('missing', 'passed'), settledCheck('passed', undefined)]).toEqual(['passed', 'passed', 'passed']);
    expect([settledCheck('failed', 'passed'), settledCheck('running', 'failed'), settledCheck('running', undefined), settledCheck('missing', 'missing')]).toEqual(['failed', 'running', 'running', 'missing']);
  });

  it('goes by the newest run of `check` by GitHub Actions; one cancelled or skipped says nothing', () => {
    expect(checkResult({ check_runs: [run()] })).toBe('passed');
    expect(checkResult({ check_runs: [run(), run({ conclusion: 'failure', started_at: LATER })] })).toBe('failed');
    expect(checkResult({ check_runs: [run({ conclusion: 'failure' }), run({ started_at: LATER })] })).toBe('passed');
    expect(checkResult({ check_runs: [run(), run({ status: 'in_progress', conclusion: null, started_at: LATER })] })).toBe('running');
    // 1.13.0's own: a weekly run cancelled between two that passed
    expect(checkResult({ check_runs: [run({ conclusion: 'cancelled', started_at: LATER }), run()] })).toBe('passed');
    expect(checkResult({ check_runs: [run({ conclusion: 'cancelled' })] })).toBe('missing');
    for (const none of [null, {}, { check_runs: [] }, { check_runs: [run({ name: 'a11y (light 390)' })] }, { check_runs: [run({ app: { slug: 'someone-elses' } })] }]) expect(checkResult(none)).toBe('missing');
  });
});
