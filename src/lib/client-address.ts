// What a request's address counts as, for throttling (ARCH.md §8, §16 #121). Pure: a string in, a key out.
//
// An IPv4 address is its own key, as it always was. An IPv6 address is keyed by its /64 — the first four groups — since
// that is what one subscriber is given at the least: keyed in full, a single home line has 2^64 addresses to guess
// from, and no counter of ten ever fills. (Some lines are given a /56 or a /48: more keys, still a few hundred or a
// few tens of thousands rather than without end; the ceiling across every address is what covers those.)

/** No `cf-connecting-ip` at all: `wrangler dev` and the tests. */
export const LOCAL_ADDRESS = 'local';

/** A header that is no address. Cloudflare never sends one; whatever does shares one key, so making them up makes no new counters. */
export const INVALID_ADDRESS = 'invalid';

const ipv4 = (s: string): number[] | null => {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return null;
  const octets = s.split('.').map(Number);
  return octets.every((o) => o <= 255) ? octets : null;
};

/** The eight 16-bit groups of an IPv6 address — `::`, and a dotted IPv4 tail, read — or null for anything else. */
function ipv6Groups(s: string): number[] | null {
  if (s.length > 45 || !/^[0-9a-f:.]+$/.test(s) || !s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const read = (part: string, end: boolean): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    const pieces = part.split(':');
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.includes('.')) {
        const v4 = end && i === pieces.length - 1 ? ipv4(piece) : null; // only ever the last 32 bits
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(piece)) return null;
        out.push(parseInt(piece, 16));
      }
    }
    return out;
  };
  const head = read(halves[0]!, halves.length === 1);
  const tail = halves.length === 2 ? read(halves[1]!, true) : [];
  if (!head || !tail) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  if (head.length + tail.length > 7) return null; // `::` stands for one group of zeros at least
  return [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/**
 * The key an address is counted under: the IPv4 address itself; an IPv6 address's /64 ("2001:db8:1:2::/64"); an
 * IPv4-mapped IPv6 address (`::ffff:203.0.113.9`) as the IPv4 address it is; `local` with no header; `invalid` for
 * anything that is no address. Brackets and a zone id (`%eth0`) are dropped first.
 */
export function addressKey(header: string | undefined | null): string {
  if (header === undefined || header === null) return LOCAL_ADDRESS;
  let s = header.trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  const v4 = ipv4(s);
  if (v4) return v4.join('.');
  const g = ipv6Groups(s);
  if (!g) return INVALID_ADDRESS;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return [g[6]! >> 8, g[6]! & 255, g[7]! >> 8, g[7]! & 255].join('.');
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
}
