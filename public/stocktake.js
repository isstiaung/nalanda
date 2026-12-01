// A stocktake's walk along a shelf (ARCH.md §16 #112): every barcode scanned, held on this device until the report is
// read. An entry is the barcode and when it was scanned — nothing else, exactly as a held scan (scan-queue.js) — in a
// database of its own, so a stocktake never joins the Add page's queue and never adds an item by itself. Beside it,
// localStorage 'nalanda:stocktake' notes which shelf (and location) the walk is of, so another shelf's page doesn't
// take it for its own. Whose it is: the account whose stamp the device holds (scan-queue.js's mine()); app.js empties
// both when a different account signs in and on logout, and the server refuses a report asked with another
// account's stamp. The titles the list shows are asked for as each barcode lands and kept in the page alone.
//
// The server keeps nothing: "Show the report" posts the barcodes to POST /libraries/:id/stocktake/report, PART a
// request, and the page joins the answers.

// The store and the report loop, with no DOM in them, so a test runs them (test/stocktake-browser.spec.ts).
window.nalandaStocktake = (() => {
  const DB = 'nalanda-stocktake';
  const STORE = 'scans';
  const SCOPE_KEY = 'nalanda:stocktake';

  /** A barcode as a scanner reads it, or an old ISBN-10 as typed — hyphens and spaces aside — or null. */
  const normalize = (raw) => {
    const code = String(raw ?? '').replace(/[\s-]/g, '').toUpperCase();
    return /^(?:\d{8,14}|\d{9}[\dX])$/.test(code) ? code : null;
  };

  const mine = () => !!window.nalandaScanQueue && window.nalandaScanQueue.mine();
  const supported = () => {
    try {
      return typeof indexedDB !== 'undefined' && indexedDB !== null;
    } catch {
      return false;
    }
  };

  /** Which shelf's walk the device holds: { scope, path }, or null. */
  function scopeOf() {
    try {
      const held = JSON.parse(localStorage.getItem(SCOPE_KEY) || 'null');
      return held && typeof held.scope === 'string' && typeof held.path === 'string' ? held : null;
    } catch {
      return null;
    }
  }
  function setScope(scope, path) {
    try {
      localStorage.setItem(SCOPE_KEY, JSON.stringify({ scope, path }));
    } catch {
      // not noted: the walk is still this page's while it is open
    }
  }

  function open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'barcode' });
      req.onsuccess = () => {
        const db = req.result;
        // a logout or a different sign-in in another tab deletes the database: let go of it at once
        db.onversionchange = () => db.close();
        resolve(db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  /** One transaction; `work` issues its requests synchronously and returns a getter for the result. */
  async function tx(mode, work) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const result = work(t.objectStore(STORE));
        t.oncomplete = () => resolve(result());
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      });
    } finally {
      db.close();
    }
  }

  /** Every scan of the walk, oldest first. */
  async function list() {
    if (!supported() || !mine()) return [];
    const all = await tx('readonly', (s) => {
      const req = s.getAll();
      return () => req.result;
    });
    return all.sort((a, b) => (a.scannedAt < b.scannedAt ? -1 : a.scannedAt > b.scannedAt ? 1 : 0));
  }

  /**
   * Adds a barcode to the walk of `scope`. Resolves { added, count, at, why } — why is 'unsupported', 'nobody' (no
   * one's stamp on the device, or someone else's), 'invalid', 'other' (the device holds another shelf's walk),
   * 'already' (on the list once; its first time stands) or 'full'.
   */
  async function add(raw, { scope, path, limit }) {
    if (!supported()) return { added: false, count: 0, why: 'unsupported' };
    if (!mine()) return { added: false, count: 0, why: 'nobody' };
    const code = normalize(raw);
    if (!code) return { added: false, count: 0, why: 'invalid' };
    const held = scopeOf();
    const at = new Date().toISOString();
    const outcome = await tx('readwrite', (s) => {
      let result = { added: false, count: 0, why: '' };
      const existing = s.get(code);
      existing.onsuccess = () => {
        // asked from inside the first answer, so the transaction stays open for the put
        const total = s.count();
        total.onsuccess = () => {
          if (total.result > 0 && held && held.scope !== scope) result = { added: false, count: total.result, why: 'other' };
          else if (existing.result) result = { added: false, count: total.result, why: 'already' };
          else if (total.result >= limit) result = { added: false, count: total.result, why: 'full' };
          else {
            s.put({ barcode: code, scannedAt: at });
            result = { added: true, count: total.result + 1, at, why: '' };
          }
        };
      };
      return () => result;
    });
    if (outcome.added && (!held || held.scope !== scope)) setScope(scope, path);
    return outcome;
  }

  async function remove(code) {
    if (!supported() || !mine()) return;
    await tx('readwrite', (s) => {
      s.delete(String(code));
      return () => undefined;
    });
  }

  /** Deletes the walk and the note of whose shelf it was. Resolves once it's gone, or when another tab holds it open. */
  function clear() {
    try {
      localStorage.removeItem(SCOPE_KEY);
    } catch {
      // nothing stored, nothing to forget
    }
    return new Promise((resolve) => {
      try {
        const req = indexedDB.deleteDatabase(DB);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  /** The codes in parts of `size`, in order, each once. A walk of nothing is one empty part: the report of an unscanned shelf. */
  function split(codes, size) {
    const out = [[]];
    const had = new Set();
    for (const code of codes) {
      if (had.has(code)) continue;
      had.add(code);
      if (out[out.length - 1].length === size) out.push([]);
      out[out.length - 1].push(code);
    }
    return out;
  }

  /**
   * Posts every part in turn and keeps the answers (HTML, one per part). Each answer names the items it found on the
   * shelf (data-seen); the last part is told them all, so it calls none of them missing. Stops at the first part that
   * fails — a refusal, a lapsed session, no connection — and says so in `failed`: a report is all its parts or none.
   */
  async function run({ url, codes, location, scanOwner, size, onPart, fetch: doFetch }) {
    const send = doFetch || ((...args) => fetch(...args));
    const parts = split(codes, size);
    const out = { parts: [], seen: [], sent: 0, failed: null };
    // an item is named to the last part once, however many parts found it (two editions' barcodes, two parts): the
    // server takes as many ids as the earlier parts of a full walk can name, so this list is never refused for its length
    const named = new Set();
    for (let i = 0; i < parts.length; i++) {
      const last = i === parts.length - 1;
      let res = null;
      try {
        res = await send(url, {
          method: 'POST',
          // HX-Request: a lapsed session is answered with a sentence, not the login page (src/index.ts)
          headers: { 'content-type': 'application/json', 'HX-Request': 'true' },
          body: JSON.stringify({ codes: parts[i], location: location || null, scanOwner, last, ...(last ? { seen: out.seen } : {}) }),
          redirect: 'manual',
        });
      } catch {
        res = null;
      }
      const signedOut = !!res && (res.type === 'opaqueredirect' || res.status === 0 || res.status === 401);
      if (!res || signedOut || !res.ok) {
        let why = '';
        if (res && !signedOut) {
          try {
            why = (await res.text()).slice(0, 200);
          } catch {
            why = '';
          }
          why = why || `${res.status}`;
        }
        out.failed = { at: out.sent, kind: !res ? 'offline' : signedOut ? 'signedOut' : 'refused', why };
        break;
      }
      const html = await res.text();
      const seen = /data-seen="([\d,]*)"/.exec(html);
      if (seen && seen[1]) {
        for (const id of seen[1].split(',').map(Number)) {
          if (named.has(id)) continue;
          named.add(id);
          out.seen.push(id);
        }
      }
      out.parts.push(html);
      out.sent += parts[i].length;
      if (onPart) await onPart(out.sent, codes.length);
    }
    return out;
  }

  return { normalize, supported, mine, scopeOf, list, add, remove, clear, split, run, SCOPE_KEY };
})();

(() => {
  const section = document.getElementById('stocktake');
  const api = window.nalandaStocktake;
  if (!section || !api) return;
  const list = document.getElementById('stocktake-list');
  const empty = document.getElementById('stocktake-empty');
  const countEl = document.getElementById('stocktake-count');
  const live = document.getElementById('stocktake-live');
  const form = document.getElementById('stocktake-entry');
  const input = document.getElementById('stocktake-code');

  // The bar stays stuck to the top of the view, and what takes focus must stop below it, not under it (WCAG 2.4.11).
  // Its height changes — the last scan's title wraps — so the page's scroll padding (app.css reads --stocktake-bar)
  // is measured: where the bar sticks, and how tall it is now.
  const bar = document.querySelector('.stocktake-bar');
  if (bar) {
    const measure = () => {
      const top = parseFloat(getComputedStyle(bar).top) || 0;
      document.documentElement.style.setProperty('--stocktake-bar', `${Math.ceil(top + bar.offsetHeight)}px`);
    };
    measure();
    if (typeof ResizeObserver === 'function') new ResizeObserver(measure).observe(bar);
    window.addEventListener('resize', measure);
  }
  const box = document.getElementById('stocktake-report');
  const reportButton = document.getElementById('stocktake-report-button');
  const other = document.getElementById('stocktake-other');
  const { scope, path, base, location: place = '' } = section.dataset;
  const part = Number(section.dataset.part) || 500;
  const limit = Number(section.dataset.max) || 2000;
  const moveMax = Number(section.dataset.moveMax) || 250;

  // the page's fixed sentences, in its language, with the numbers filled in (data-msg-* on the section)
  const fill = (text, params) => text.replace(/\{(\w+)\}/g, (whole, name) => (name in params ? String(params[name]) : whole));
  const msg = (name, params = {}) => fill(section.dataset[name] || '', params);
  const say = (text) => {
    live.textContent = text;
  };

  // The walk's states, held here and nowhere else, mirrored on the section as data-stocktake (§16 #105):
  //
  //   loading ──the device's list read──▶ ready ⇄ reporting          (Show the report, until every part has answered)
  //      ├──it holds another shelf's walk──▶ other ──Start over here──▶ ready
  //      └──no storage, or nobody's stamp──▶ unavailable
  //
  // A barcode is taken only when ready; the report is asked for only when ready, so a second tap sends nothing.
  let state = 'loading';
  function enter(next) {
    state = next;
    section.dataset.stocktake = next;
    other.hidden = next !== 'other';
    if (next === 'reporting') reportButton.setAttribute('aria-busy', 'true');
    else reportButton.removeAttribute('aria-busy');
    box.setAttribute('aria-busy', next === 'reporting' ? 'true' : 'false');
  }

  function setCount(n) {
    countEl.textContent = String(n);
    empty.hidden = n > 0;
  }
  const rows = () => list.querySelectorAll(':scope > li').length;
  // a report is of the list it was asked with: once the list changes, it goes
  const stale = () => box.replaceChildren();

  const two = (n) => String(n).padStart(2, '0');

  /** A scan as the list shows it: the barcode, when, what it is once the server has said, and a way to take it off. */
  function row(scan) {
    const li = document.createElement('li');
    li.dataset.code = scan.barcode;
    const what = document.createElement('span');
    what.className = 'stocktake-what';
    const code = document.createElement('span');
    code.className = 'mono';
    code.textContent = scan.barcode;
    const title = document.createElement('span');
    title.className = 'stocktake-title';
    what.append(code, ' ', title);
    const at = scan.scannedAt ? new Date(scan.scannedAt) : null;
    if (at && !Number.isNaN(at.getTime())) {
      const time = document.createElement('time');
      time.className = 'mono stocktake-code';
      time.setAttribute('datetime', scan.scannedAt);
      time.textContent = `${two(at.getHours())}:${two(at.getMinutes())}`;
      li.append(what, time);
    } else {
      li.append(what);
    }
    const drop = document.createElement('button');
    drop.type = 'button';
    drop.className = 'btn btn-quiet';
    drop.setAttribute('data-remove', '');
    drop.setAttribute('aria-label', msg('labelRemoveCode', { code: scan.barcode }));
    drop.textContent = msg('labelRemove');
    li.append(drop);
    return li;
  }

  /** What the catalog says a barcode is, or null when it can't be asked (no signal, a lapsed session): the scan stands either way. */
  async function check(code) {
    if (navigator.onLine === false) return null;
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 4000);
    try {
      const res = await fetch(`${base}/check?${new URLSearchParams({ code, location: place })}`, {
        headers: { 'HX-Request': 'true' },
        redirect: 'manual',
        signal: stop.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data && typeof data.where === 'string' ? data : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  function name(li, hit) {
    const title = li.querySelector('.stocktake-title');
    if (!title || !hit) return;
    if (hit.where === 'unknown') title.textContent = `— ${msg('msgNotCatalogued')}`;
    else title.textContent = `${hit.title || ''}${hit.where === 'elsewhere' ? ` — ${msg('msgElsewhereShort')}` : ''}`;
    li.dataset.where = hit.where;
  }

  const WHY = { already: 'msgAlready', full: 'msgFull', invalid: 'msgInvalid', other: 'msgOther' };

  /** One barcode, from the camera or the field. Resolves whether it joined the list. */
  async function take(raw) {
    if (state === 'reporting') {
      say(msg('msgBusy'));
      return false;
    }
    if (state !== 'ready') {
      say(state === 'other' ? document.getElementById('stocktake-other-text').textContent : msg('msgUnavailable'));
      return false;
    }
    const code = api.normalize(raw);
    if (!code) {
      say(msg('msgInvalid', { code: String(raw).slice(0, 40) }));
      return false;
    }
    let outcome;
    try {
      outcome = await api.add(code, { scope, path, limit });
    } catch {
      say(msg('msgUnavailable'));
      return false;
    }
    if (!outcome.added) {
      say(msg(WHY[outcome.why] || 'msgUnavailable', { code, max: limit, n: outcome.count }));
      return false;
    }
    stale();
    const li = row({ barcode: code, scannedAt: outcome.at });
    list.prepend(li); // newest first: the last scan is the one in sight
    setCount(outcome.count);
    // said once, when the catalog has answered — or hasn't: the count and the barcode, then what it is
    const hit = await check(code);
    name(li, hit);
    const params = { n: outcome.count, code, title: (hit && hit.title) || code };
    say(msg(!hit ? 'msgHeld' : hit.where === 'here' ? 'msgHere' : hit.where === 'elsewhere' ? 'msgElsewhere' : 'msgUnknown', params));
    return true;
  }

  // the camera (scanner.js, loaded after this) hands every barcode here, and keeps going
  window.nalandaScanSink = { found: take, hint: () => msg('msgHint') };

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const typed = input.value.trim();
    if (!typed) return;
    input.value = '';
    take(typed);
    input.focus();
  });

  list.addEventListener('click', async (e) => {
    const button = e.target.closest?.('[data-remove]');
    const li = button?.closest('li');
    if (!li || state === 'reporting') return;
    const code = li.dataset.code;
    await api.remove(code);
    // focus goes to the next scan's Remove, the one before, or back to the field — never nowhere
    const next = (li.nextElementSibling || li.previousElementSibling)?.querySelector('[data-remove]') || input;
    li.remove();
    stale();
    setCount(rows());
    say(msg('msgRemoved', { code, n: rows() }));
    next.focus();
  });

  async function startOver() {
    if (state === 'reporting') return;
    await api.clear();
    list.replaceChildren();
    stale();
    setCount(0);
    enter('ready');
    say(msg('msgCleared'));
    input.focus();
  }
  // the confirmation is the page's own (data-confirm, in the layout's head): a refusal never reaches these
  document.getElementById('stocktake-clear').addEventListener('click', startOver);
  document.getElementById('stocktake-other-clear').addEventListener('click', startOver);

  /** The parts' answers as one report: a later part's rows join the first part's groups, an item or a barcode once. */
  function join(parts) {
    const docs = parts
      .map((html) => {
        const template = document.createElement('template');
        template.innerHTML = html; // our own server's answer, rendered and escaped there
        return template.content.querySelector('.stocktake-part');
      })
      .filter(Boolean);
    const first = docs[0];
    if (!first) return null;
    for (const later of docs.slice(1)) {
      for (const group of later.querySelectorAll('[data-group]')) {
        const mine = first.querySelector(`[data-group="${group.dataset.group}"]`);
        if (!mine) {
          // only the last part says what is missing: it goes after Here, the rest at the end
          const here = first.querySelector('[data-group="here"]');
          if (group.dataset.group === 'missing' && here) here.after(group);
          else first.append(group);
          continue;
        }
        const ul = mine.querySelector('ul.stocktake-rows');
        for (const li of group.querySelectorAll('ul.stocktake-rows > li')) {
          const key = li.dataset.item ? `[data-item="${li.dataset.item}"]` : `[data-code="${li.dataset.code}"]`;
          if (!ul.querySelector(`:scope > li${key}`)) ul.append(li);
        }
      }
    }
    if (docs.length > 1) {
      for (const name of ['here', 'elsewhere', 'unknown']) {
        const group = first.querySelector(`[data-group="${name}"]`);
        if (!group) continue;
        const n = group.querySelectorAll('ul.stocktake-rows > li').length;
        group.querySelector('[data-count]').textContent = n.toLocaleString('en-US');
        group.querySelector('[data-empty]').hidden = n > 0;
        const all = group.querySelector('[data-move-all]');
        if (all) all.hidden = n < 2 || n > moveMax;
        const handoff = group.querySelector('[data-handoff-row]');
        if (handoff) handoff.hidden = n === 0;
      }
    }
    return first;
  }

  function refuse(text) {
    const p = document.createElement('p');
    p.className = 'error';
    p.setAttribute('role', 'alert');
    p.textContent = text;
    box.replaceChildren(p);
    say('');
  }

  async function report() {
    if (state !== 'ready') return; // loading, already reporting, or not this page's walk
    enter('reporting');
    say(msg('msgWorking'));
    let result;
    try {
      const scans = await api.list();
      result = await api.run({
        url: `${base}/report`,
        codes: scans.map((s) => s.barcode),
        location: place,
        scanOwner: document.body.dataset.scanOwner || '',
        size: part,
        onPart: (sent, total) => {
          if (sent < total) say(msg('msgProgress', { sent, total }));
        },
      });
    } catch {
      result = { parts: [], failed: { kind: 'refused', why: '' } };
    }
    enter('ready');
    const whole = result.failed ? null : join(result.parts);
    if (!whole) {
      const failed = result.failed || { kind: 'refused', why: '' };
      refuse(failed.kind === 'offline' ? msg('msgOffline') : failed.kind === 'signedOut' ? msg('msgSignedOut') : msg('msgFailed', { why: failed.why }));
      return;
    }
    box.replaceChildren(whole);
    say(msg('msgDone'));
    box.querySelector('#stocktake-report-title')?.focus();
  }
  reportButton.addEventListener('click', report);

  // "Hold these for Add items": the barcodes nothing was found for join the Add page's own queue (scan-queue.js),
  // where its review list looks them up and "Add all" adds them. Nothing is added from here.
  box.addEventListener('click', async (e) => {
    const button = e.target.closest?.('[data-stocktake-handoff]');
    const queue = window.nalandaScanQueue;
    if (!button || !queue) return;
    let held = 0;
    let not = 0;
    for (const li of box.querySelectorAll('[data-group="unknown"] li[data-hold]')) {
      try {
        const outcome = await queue.hold(li.dataset.hold);
        if (outcome.held || outcome.why === 'already') held++;
        else not++;
      } catch {
        not++;
      }
    }
    say(msg(not ? 'msgHandedSome' : 'msgHanded', { n: held, m: not }));
  });

  // Someone else signed in from another tab (app.js rewrote the stamp and emptied the walk): this list isn't theirs.
  window.addEventListener('storage', (e) => {
    if (window.nalandaScanQueue && e.key === window.nalandaScanQueue.OWNER_KEY) location.reload();
  });

  (async () => {
    if (!api.supported() || !api.mine()) {
      enter('unavailable');
      say(msg('msgUnavailable'));
      return;
    }
    let scans = [];
    try {
      scans = await api.list();
    } catch {
      enter('unavailable');
      say(msg('msgUnavailable'));
      return;
    }
    const held = api.scopeOf();
    if (scans.length && held && held.scope !== scope) {
      document.getElementById('stocktake-other-text').textContent = msg('msgOther', { n: scans.length });
      // back to the walk it holds — only ever a stocktake page of this app
      if (/^\/libraries\/\d{1,15}\/stocktake(?:\?location=[^#\\\s]*)?$/.test(held.path)) document.getElementById('stocktake-other-link').setAttribute('href', held.path);
      enter('other');
      return;
    }
    list.replaceChildren(...scans.reverse().map(row));
    setCount(scans.length);
    enter('ready');
    // back from a "Move here": the report again, of the shelf as it now is
    if (section.dataset.auto && scans.length) report();
  })();
})();
