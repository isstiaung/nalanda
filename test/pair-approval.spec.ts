// What the phone is shown before it approves a device (ARCH.md §16 #122): the device asking — its browser and system,
// roughly where Cloudflare's lookup put it, when it asked — beside this device, with what differs said in words; and a
// box to tick, "This is my device, and I started this just now", checked on the server: without it the number isn't
// looked at, and the request is neither approved nor ended. Everything #99 held still holds (test/device-pairing.spec.ts).
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createUser, updateSiteSettings } from '../src/db/queries';
import { hashPassword, SESSION_COOKIE } from '../src/lib/auth';
import { systemOf } from '../src/lib/devices';
import { countryName, MAX_PLACE, placeLine, placeOf } from '../src/lib/place';
import app from '../src/index';
import { rows } from './member-helpers';

const ORIGIN = 'http://nalanda.test';
const WINDOWS_CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const PUNE = { city: 'Pune', region: 'Maharashtra', country: 'IN' };
const CHENNAI = { city: 'Chennai', region: 'Tamil Nadu', country: 'IN' };
const ASHBURN = { city: 'Ashburn', region: 'Virginia', country: 'US' };

type Init = { cookie?: string; form?: Record<string, string>; ua?: string; htmx?: boolean; cf?: unknown };

/** A request as Cloudflare would hand it over: `cf` is its own lookup, absent unless given. */
async function send(path: string, init: Init = {}): Promise<Response> {
  const headers: Record<string, string> = { origin: ORIGIN, cookie: init.cookie ?? '', 'cf-connecting-ip': '203.0.113.9' };
  if (init.ua !== undefined) headers['user-agent'] = init.ua;
  if (init.htmx) headers['HX-Request'] = 'true';
  let body: string | undefined;
  if (init.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.form).toString();
  }
  const request = new Request(`${ORIGIN}${path}`, { method: init.form ? 'POST' : 'GET', headers, body, redirect: 'manual', ...(init.cf === undefined ? {} : { cf: init.cf }) } as RequestInit);
  const ctx = createExecutionContext();
  const res = await app.fetch(request, env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const cookieNamed = (res: Response, name: string): string | null => {
  const m = new RegExp(`${name}=([^;]*)`).exec(res.headers.get('set-cookie') ?? '');
  return m && m[1] ? `${name}=${m[1]}` : null;
};

/** ravi, signed in on his iPhone. */
async function ravi(): Promise<string> {
  await createUser(env.DB, { username: 'ravi', passwordHash: await hashPassword('a-good-password'), role: 'member', mustChangePassword: false });
  return cookieNamed(await send('/auth/login', { form: { username: 'ravi', password: 'a-good-password' }, ua: IPHONE }), SESSION_COOKIE)!;
}

/** A new device taps "Sign in with your phone". */
async function ask(init: { ua?: string; cf?: unknown } = {}) {
  const res = await send('/pair/scan', { form: {}, ua: init.ua ?? WINDOWS_CHROME, cf: init.cf });
  expect(res.status).toBe(200);
  const html = await res.text();
  const token = /data-qr="http:\/\/nalanda\.test\/pair\/approve\/([A-Za-z0-9_-]{43})"/.exec(html)![1]!;
  const digits = /class="pair-digits mono">(\d\d)</.exec(html)![1]!;
  const request = /hx-post="\/pair\/scan\/status\?r=([0-9a-f]{12})"/.exec(html)![1]!; // the poll is a POST (§16 #120)
  const pollCookie = cookieNamed(res, 'nalanda_pair')!;
  return { token, digits, html, pollCookie, poll: () => send(`/pair/scan/status?r=${request}`, { cookie: pollCookie, htmx: true, form: {}, ua: init.ua ?? WINDOWS_CHROME }) };
}

const pairing = () => rows<{ device: string; place: string | null; country: string | null; approved: string | null }>('SELECT device, place, country, approved_at AS approved FROM device_pairings');
/** The page's text, tags and runs of space aside: what is read, in the order it is read. */
const textOf = (html: string) => html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const wrongDigits = (digits: string) => String(((Number(digits) - 10 + 1) % 90) + 10);

describe('what is recorded when a device asks', () => {
  it('is its browser and system, a city and region, a country’s two letters — and nothing else of the request', async () => {
    await ask({ cf: { ...PUNE, latitude: '18.5196', longitude: '73.8553', postalCode: '411001', asOrganization: 'Example Broadband', timezone: 'Asia/Kolkata', colo: 'BOM' } });
    expect(await pairing()).toEqual([{ device: 'Chrome · Windows', place: 'Pune, Maharashtra', country: 'IN', approved: null }]);
    const kept = JSON.stringify(await rows('SELECT * FROM device_pairings'));
    for (const never of ['18.5196', '73.8553', '411001', 'Example Broadband', 'Asia/Kolkata', 'BOM', 'Mozilla', 'Windows NT', '203.0.113.9']) expect(kept, never).not.toContain(never);
  });

  it('is nothing where Cloudflare says nothing: no cf at all, an empty one, an unknown country, Tor', async () => {
    for (const cf of [undefined, {}, { country: 'XX' }, { country: 'T1' }, { city: '', region: '  ', country: '' }, { city: null, country: null }]) {
      await env.DB.prepare('DELETE FROM device_pairings').run();
      await ask({ cf });
      expect(await pairing(), JSON.stringify(cf)).toEqual([{ device: 'Chrome · Windows', place: null, country: null, approved: null }]);
    }
  });

  it('goes with the pairing row, and reaches the session only as the device name a session always kept', async () => {
    const phone = await ravi();
    const laptop = await ask({ cf: PUNE });
    await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { mine: '1', digits: laptop.digits }, cf: CHENNAI });
    expect((await laptop.poll()).headers.get('HX-Redirect')).toBe('/');
    expect(await rows('SELECT * FROM device_pairings')).toEqual([]);
    const sessions = JSON.stringify(await rows('SELECT * FROM sessions'));
    expect(sessions).toContain('Chrome · Windows');
    for (const never of ['Pune', 'Maharashtra', 'Chennai', 'Tamil Nadu', '"IN"']) expect(sessions, never).not.toContain(never);
    // and nowhere else in the database
    const users = JSON.stringify(await rows('SELECT * FROM users'));
    expect(users).not.toContain('Pune');
  });

  it('reads cf as untrusted: only strings, one line, no control or direction-changing characters, cut to a length', () => {
    expect(placeOf(undefined)).toEqual({ place: null, country: null });
    expect(placeOf('Pune')).toEqual({ place: null, country: null });
    expect(placeOf({ city: 42, region: ['x'], country: { a: 1 } })).toEqual({ place: null, country: null });
    expect(placeOf({ city: 'Pune', region: 'Maharashtra', country: 'IN' })).toEqual({ place: 'Pune, Maharashtra', country: 'IN' });
    expect(placeOf({ city: 'Singapore', region: 'Singapore', country: 'SG' })).toEqual({ place: 'Singapore', country: 'SG' });
    expect(placeOf({ region: 'Kerala', country: 'IN' })).toEqual({ place: 'Kerala', country: 'IN' });
    expect(placeOf({ city: ' Pu\nne\u0000\u202e ', country: 'in' })).toEqual({ place: 'Pu ne', country: null });
    expect(placeOf({ country: 'IND' }).country).toBeNull();
    expect(placeOf({ country: '<b>' }).country).toBeNull();
    const long = placeOf({ city: 'A'.repeat(500), region: 'B'.repeat(500), country: 'IN' });
    expect(long.place!.length).toBeLessThanOrEqual(MAX_PLACE);
    expect(long.place).toBe(`${'A'.repeat(40)}, ${'B'.repeat(38)}`);
    expect(placeOf({ city: '\u{1F600}'.repeat(60), country: 'IN' }).place).toBe('\u{1F600}'.repeat(40)); // cut between characters, not through one
    expect(placeLine({ place: 'Pune, Maharashtra', country: 'IN' }, 'en')).toBe('Pune, Maharashtra, India');
    expect(placeLine({ place: null, country: 'IN' }, 'en')).toBe('India');
    expect(placeLine({ place: null, country: null }, 'en')).toBeNull();
    expect(countryName('US', 'en')).toBe('United States');
    expect(countryName('not a code', 'en')).toBe('not a code'); // never throws: the letters, where there is no name
  });

  it('tells a device’s system from its name', () => {
    expect(systemOf('Chrome · Windows')).toBe('Windows');
    expect(systemOf('Safari · iPhone')).toBe('iPhone');
    expect(systemOf('macOS')).toBe('macOS');
    expect(systemOf('Chrome')).toBeNull();
    expect(systemOf('')).toBeNull();
  });
});

describe('the approve page', () => {
  it('shows the device asking — what it is, near where, how long ago, as whom — before the form, beside this device', async () => {
    const phone = await ravi();
    const laptop = await ask({ cf: PUNE });
    await env.DB.prepare(`UPDATE device_pairings SET created_at = datetime('now', '-70 seconds')`).run();
    const res = await send(`/pair/approve/${laptop.token}`, { cookie: phone, ua: IPHONE, cf: CHENNAI });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    const text = textOf(html);
    expect(text).toContain('A device is asking to sign in as you Device Chrome · Windows Where near Pune, Maharashtra, India Asked a minute ago Would sign in as ravi');
    expect(text).toContain('This device, for comparison Device Safari · iPhone Where near Chennai, Tamil Nadu, India');
    // a heading and a description list, met before the form and its warning
    expect(html).toMatch(/<section class="pair-asking" aria-labelledby="pair-asking"><h2 id="pair-asking">A device is asking to sign in as you<\/h2><dl class="props">/);
    expect(html.indexOf('id="pair-asking"')).toBeLessThan(html.indexOf('If someone sent you this link'));
    expect(html.indexOf('If someone sent you this link')).toBeLessThan(html.indexOf('action="/pair/approve/'));
    expect(html.indexOf('name="mine"')).toBeLessThan(html.indexOf('name="digits"'));
    // honest about what a location is
    expect(text).toContain('approximate, to the nearest city at best, and it can be wrong — or somewhere else entirely behind a VPN');
    // the same country: nothing said about countries; a different system is said, in words
    expect(text).not.toContain('A different country.');
    expect(text).toContain('A different kind of device. That one is Windows; this one is iPhone.');
    // a real, required checkbox, and still never the number
    expect(html).toMatch(/<input type="checkbox" name="mine" value="1" required=""\/> This is my device, and I started this just now/);
    expect(html).not.toContain(`>${laptop.digits}<`);
    expect(html).not.toContain('role="alert"');
    // opening it changed nothing and signed nobody in
    expect(cookieNamed(res, SESSION_COOKIE)).toBeNull();
    expect((await pairing())[0]!.approved).toBeNull();
    expect((await laptop.poll()).status).toBe(204);
  });

  it('says a different country in words, naming both; and nothing about systems when they are the same', async () => {
    const phone = await ravi();
    const stranger = await ask({ ua: IPHONE, cf: ASHBURN });
    const html = await (await send(`/pair/approve/${stranger.token}`, { cookie: phone, ua: IPHONE, cf: CHENNAI })).text();
    const text = textOf(html);
    expect(text).toContain('Where near Ashburn, Virginia, United States');
    expect(text).toContain('A different country. That device appears to be in United States; this one is in India. Unless you know why, don’t sign it in.');
    expect(html).toMatch(/<p class="pair-differs"><strong>A different country\.<\/strong>/); // words, in the page's own text — not a colour
    expect(text).not.toContain('A different kind of device.');
  });

  it('says "location unknown" where it is — for either device — and never guesses or compares what it doesn’t know', async () => {
    const phone = await ravi();
    const laptop = await ask(); // no cf
    const text = textOf(await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, ua: IPHONE, cf: CHENNAI })).text());
    expect(text).toContain('Device Chrome · Windows Where location unknown Asked just now');
    expect(text).not.toContain('A different country.');
    const there = await ask({ cf: ASHBURN });
    const blind = textOf(await (await send(`/pair/approve/${there.token}`, { cookie: phone, ua: IPHONE })).text());
    expect(blind).toContain('This device, for comparison Device Safari · iPhone Where location unknown');
    expect(blind).not.toContain('A different country.');
    // a country and no city: "in", not "near"
    const country = await ask({ cf: { country: 'DE' } });
    expect(textOf(await (await send(`/pair/approve/${country.token}`, { cookie: phone, ua: IPHONE })).text())).toContain('Where in Germany Asked');
  });

  it('counts the minutes since it was asked', async () => {
    const phone = await ravi();
    const laptop = await ask({ cf: PUNE });
    const page = async () => textOf(await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, ua: IPHONE })).text());
    expect(await page()).toContain('Asked just now');
    await env.DB.prepare(`UPDATE device_pairings SET created_at = datetime('now', '-200 seconds')`).run();
    expect(await page()).toContain('Asked 3 minutes ago');
  });

  it('shows a hostile User-Agent and a hostile city only as escaped text, cut short — never the raw User-Agent', async () => {
    const phone = await ravi();
    const ua = `"><script>alert(1)</script><img src=x onerror=alert(2)> Chrome/130 Windows ${'Z'.repeat(2000)}`;
    const cf = { city: `"><script>alert('c')</script>${'C'.repeat(300)}`, region: `' onmouseover='alert(3)`, country: '<svg/onload=alert(4)>' };
    const laptop = await ask({ ua, cf });
    const [row] = await pairing();
    expect(row!.device).toBe('Chrome · Windows'); // what the User-Agent is recognised as, never the string
    expect(row!.place!.length).toBeLessThanOrEqual(MAX_PLACE);
    expect(row!.country).toBeNull();
    const html = await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, ua: `${IPHONE} <script>alert(5)</script>`, cf: { city: '<b onclick=alert(6)>x</b>', country: 'IN' } })).text();
    for (const raw of ['<script>alert', '<img src=x', "onmouseover='alert", 'onload=alert(4)', '<b onclick', 'ZZZZ', 'onerror=alert(2)>']) expect(html, raw).not.toContain(raw);
    expect(html).toContain('&quot;&gt;&lt;script&gt;alert(&#39;c&#39;)&lt;/script&gt;'); // the city, as the text it is
    expect(html).toContain('&lt;b onclick=alert(6)&gt;x&lt;/b&gt;');
    // and in no attribute: every place and device name sits in a <dd>'s text
    expect(html).not.toMatch(/="[^"]*(alert|Pune|Chennai)[^"]*"/);
  });

  it('is in the member’s language, the country’s name with it', async () => {
    const phone = await ravi();
    await updateSiteSettings(env.DB, { language: 'hi' });
    const laptop = await ask({ cf: PUNE });
    const html = await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, ua: IPHONE })).text();
    expect(html).toContain('एक डिवाइस आपके रूप में साइन इन करना चाहता है');
    expect(html).toContain('स्थान अज्ञात'); // this device: no cf
    expect(html).toContain('Pune, Maharashtra'); // a place is data: never translated
    expect(html).not.toContain('A device is asking');
  });
});

describe('the tick', () => {
  it('is required on the server: without it the right number approves nothing, ends nothing, and the page says so', async () => {
    const phone = await ravi();
    const laptop = await ask({ cf: PUNE });
    for (const form of [{ digits: laptop.digits }, { digits: laptop.digits, mine: '' }, { digits: laptop.digits, mine: 'on' }, { digits: laptop.digits, mine: '0' }] as Record<string, string>[]) {
      const res = await send(`/pair/approve/${laptop.token}`, { cookie: phone, ua: IPHONE, cf: CHENNAI, form });
      expect(res.status, JSON.stringify(form)).toBe(422);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const html = await res.text();
      expect(html).toMatch(/<p class="error" role="alert" id="pair-mine-error">Tick the box to say the device is yours, or choose Don’t sign it in\. Nothing was signed in, and the request is still open\.<\/p>/);
      expect(html).toMatch(/<input type="checkbox" name="mine" value="1" required="" aria-invalid="true" aria-describedby="pair-mine-error"\/>/);
      // the same page again: the device still described, the number not echoed, the box not ticked for them
      expect(textOf(html)).toContain('Device Chrome · Windows Where near Pune, Maharashtra, India');
      expect(html).not.toContain(`value="${laptop.digits}"`);
      // (the exact tag above has no `checked`; the page also carries the command palette's own ticked box)
      expect(html).not.toMatch(/name="mine"[^>]*checked/);
    }
    expect((await pairing())[0]!.approved).toBeNull();
    expect((await laptop.poll()).status).toBe(204); // still waiting: not approved, not over
    // then, ticked, it approves — the refusals cost it nothing
    expect(await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { mine: '1', digits: laptop.digits } })).text()).toContain('the other device is signing in');
    const claimed = await laptop.poll();
    expect(claimed.headers.get('HX-Redirect')).toBe('/');
    expect((await send('/account', { cookie: cookieNamed(claimed, SESSION_COOKIE)! })).status).toBe(200);
  });

  it('a wrong number without the tick is not the one wrong answer; with it, it still is', async () => {
    const phone = await ravi();
    const laptop = await ask();
    const wrong = wrongDigits(laptop.digits);
    expect((await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { digits: wrong } })).status).toBe(422);
    expect((await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { digits: 'ab' } })).status).toBe(422);
    expect(await pairing()).toHaveLength(1);
    expect((await laptop.poll()).status).toBe(204);
    // nothing about the refusal says whether the number was right
    const a = await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { digits: wrong } })).text();
    const b = await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { digits: laptop.digits } })).text();
    expect(a).toBe(b);
    // ticked, one wrong number ends it, as ever
    const said = await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { mine: '1', digits: wrong } })).text();
    expect(said).toContain('nothing was signed in');
    expect(await pairing()).toEqual([]);
    expect(await (await laptop.poll()).text()).toContain('This request is over');
    expect((await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { mine: '1', digits: laptop.digits } })).status).toBe(410);
  });

  it('is not needed to decline: Don’t sign it in ends the request with no tick and no number', async () => {
    const phone = await ravi();
    const laptop = await ask();
    expect(await (await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { decline: '1' } })).text()).toContain('Nothing was signed in.');
    expect(await pairing()).toEqual([]);
  });

  it('does not outlive the request: with no tick, a request past its minutes is gone, not asked again', async () => {
    const phone = await ravi();
    const laptop = await ask();
    await env.DB.prepare(`UPDATE device_pairings SET expires_at = datetime('now', '-1 minute')`).run();
    expect((await send(`/pair/approve/${laptop.token}`, { cookie: phone, form: { digits: laptop.digits } })).status).toBe(410);
  });

  it('is nothing a signed-out visitor or a temporary-password session reaches', async () => {
    await createUser(env.DB, { username: 'asha', passwordHash: await hashPassword('temporary-pass'), role: 'member', mustChangePassword: true });
    const temp = cookieNamed(await send('/auth/login', { form: { username: 'asha', password: 'temporary-pass' }, ua: IPHONE }), SESSION_COOKIE)!;
    const laptop = await ask({ cf: PUNE });
    for (const cookie of [temp, undefined]) {
      const seen = await send(`/pair/approve/${laptop.token}`, { cookie });
      expect(seen.status).toBe(302);
      expect(await seen.text()).not.toContain('Pune'); // not shown the device, either
      const sent = await send(`/pair/approve/${laptop.token}`, { cookie, form: { mine: '1', digits: laptop.digits } });
      expect(sent.status).toBe(302);
      expect(sent.headers.get('location')).toBe(cookie ? '/account' : '/login');
    }
    expect((await pairing())[0]!.approved).toBeNull();
    expect((await laptop.poll()).status).toBe(204);
  });
});
