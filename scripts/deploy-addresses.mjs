// Whether a deploy keeps the Worker's workers.dev and preview addresses (ARCH.md §16 #136). Pure, so a test can hold it.
//
// A library answers at its own domain, when it has one, and also at Cloudflare's: `<name>.<account>.workers.dev`, and an
// address per uploaded version. A household that puts its domain behind Cloudflare Access (runbooks/cloudflare-access.md)
// wants those gone, since they are ways round the gate. Switching them off in the dashboard doesn't last: wrangler turns
// workers.dev back on at the next deploy unless its config says otherwise. This repository's wrangler.jsonc can't say so,
// because a household with no domain has only the workers.dev address. So it is a deploy's own setting, WORKERS_DEV=off,
// in the environment or the gitignored .deploy.env, written into the copy of the config a deploy uses (scripts/deploy.mjs).
// Unset, a deploy changes nothing about either address.

const FIELDS = ['workers_dev', 'preview_urls'];

/** What WORKERS_DEV asks for: `{ off }`, or `{ error }` for a value that isn't `off` — a typo must not leave them on. */
export function devAddresses(envValue) {
  const value = (envValue ?? '').trim();
  if (!value) return { off: false };
  if (value.toLowerCase() === 'off') return { off: true };
  return { error: `WORKERS_DEV is \`${value}\`: the one value it takes is \`off\`, which deploys without the workers.dev and preview addresses. Leave it out to keep them.` };
}

/** The config with both addresses switched off: over the values it had, or added after `name` — null when it has no
 *  top-level `name` to add them after. */
export function withoutDevAddresses(source) {
  let out = source;
  for (const field of FIELDS) {
    const has = new RegExp(`("${field}"\\s*:\\s*)(true|false)`);
    if (has.test(out)) {
      out = out.replace(has, '$1false');
      continue;
    }
    const named = /(\n([ \t]*)"name"\s*:\s*"[^"]*",[ \t]*\n)/;
    if (!named.test(out)) return null;
    out = out.replace(named, `$1$2"${field}": false,\n`);
  }
  return out;
}
