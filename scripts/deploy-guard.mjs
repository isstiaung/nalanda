// What `npm run deploy` may publish from a machine set up to deploy (ARCH.md §16 #133): one that keeps the database id in
// a gitignored .deploy.env. There, no build service stands between a checkout and the live library, so the deploy itself
// refuses anything but merged, released or checked code. Pure, so a test can hold it; scripts/deploy.mjs asks git and
// GitHub.

/** `owner/name` from a GitHub remote's address, https or ssh, or '' for anything else. */
export function repositoryOf(remoteUrl) {
  return /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec((remoteUrl ?? '').trim())?.[1] ?? '';
}

/** What `git ls-remote origin refs/heads/main refs/tags/v*` says: main's commit, and each release tag's. An annotated tag
 *  is listed twice, the second time (`^{}`) with the commit it points at. */
export function remoteRefs(listed) {
  let main = '';
  const tags = {};
  for (const line of (listed ?? '').split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (!ref) continue;
    if (ref === 'refs/heads/main') main = sha;
    const tag = /^refs\/tags\/(v\d+\.\d+\.\d+)(\^\{\})?$/.exec(ref);
    if (tag && (tag[2] || !tags[tag[1]])) tags[tag[1]] = sha;
  }
  return { main, tags };
}

/** How the commit's `check` job went, from GitHub's check-runs answer. main's tip is checked again every week, so a commit
 *  can have several: the newest one speaks, leaving out any that was cancelled or skipped, which says nothing either way. */
export function checkResult(answer) {
  const runs = (Array.isArray(answer?.check_runs) ? answer.check_runs : [])
    .filter((r) => r?.name === 'check' && r.app?.slug === 'github-actions' && !['cancelled', 'skipped'].includes(r.conclusion))
    .sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at));
  if (!runs.length) return 'missing';
  if (runs[0].status !== 'completed') return 'running';
  return runs[0].conclusion === 'success' ? 'passed' : 'failed';
}

/**
 * The answer for a commit, given its own and, when it merged a pull request without changing a byte of it, the pull
 * request's. The same files need no second wait: the merge's own checks may still be running. A failure of its own stands.
 */
export function settledCheck(own, merged) {
  return (own === 'running' || own === 'missing') && merged === 'passed' ? 'passed' : own;
}

/** What this checkout is, for the deploy to say: `v1.14.0`, `main`, or '' when it is neither. */
export function publishable(head, { main, tags }) {
  return Object.keys(tags).find((tag) => tags[tag] === head) ?? (head && head === main ? 'main' : '');
}

/** Why this checkout may not go live, or '' when it may. */
export function deployProblem({ changes, head, refs, check }) {
  if (changes.trim()) return `This checkout has changes that aren't committed:\n\n${changes.trimEnd()}\n\nCommit them through a pull request, or put them aside, then deploy.`;
  if (!publishable(head, refs)) return `This checkout (${head.slice(0, 7)}) is neither the latest main on GitHub nor a release. \`git switch main && git pull\`, or \`git switch --detach vX.Y.Z\`.`;
  if (check === 'passed') return '';
  const said = {
    running: 'are still running. Wait for them, then deploy again',
    failed: 'failed. Fix main first',
    missing: "aren't there, or GitHub didn't answer. Try again in a minute",
  };
  return `The checks for ${head.slice(0, 7)} ${said[check] ?? said.missing}.`;
}
