// Small vanilla helpers: add-page tabs, mobile sidebar, a shelf's Filters on a phone, and table column choices — and, first, the installed app's
// service worker and whose offline scans this device holds.

// ── htmx, under the page's Content-Security-Policy (ARCH.md §16 #118) ──
// Set before htmx starts (it reads its settings at DOMContentLoaded; a deferred script runs before that). It never
// evaluates a string as code here — no hx-on, no js: value, no event filter — and adds no <style> of its own for an
// indicator nothing uses: the policy refuses both, so they are off rather than failing quietly in the console.
if (window.htmx) {
  window.htmx.config.allowEval = false;
  window.htmx.config.includeIndicatorStyles = false;
}

// ── the day it is here (ARCH.md §16 #69) ──
// The server's clock is UTC; a `tz` cookie tells it this device's time zone, so a Finish or Played form offers the
// right date at 2 am in Chennai. Written like the sidebar's `nav` cookie (§16 #62): a year, this origin, same-site.
(() => {
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (!zone || !/^[A-Za-z][A-Za-z0-9_+-]{0,30}(?:\/[A-Za-z0-9_+-]{1,30}){0,2}$/.test(zone)) return;
    const held = (document.cookie.match(/(?:^|;\s*)tz=([^;]*)/) || [])[1];
    if (held === zone) return;
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `tz=${zone}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
  } catch {
    /* no Intl, or no cookies: the server keeps to UTC */
  }
})();

// ── the offline scan queue belongs to whoever is signed in here (ARCH.md §16 #48) ──
// Top level, not DOMContentLoaded: this runs before the Add page's review list reads the queue (deferred scripts run
// in order, and IndexedDB serves a delete before any open queued after it).
(() => {
  const OWNER_KEY = 'nalanda:scan-owner';
  const drop = (name) =>
    new Promise((resolve) => {
      try {
        const req = indexedDB.deleteDatabase(name);
        req.onsuccess = req.onerror = req.onblocked = () => resolve();
      } catch {
        resolve();
      }
    });
  // the held scans, and a stocktake's walk with the note of which shelf it is of (§16 #112): the same account's, so
  // they go together
  const dropQueue = () => {
    try {
      localStorage.removeItem('nalanda:stocktake');
    } catch {
      // nothing stored, nothing to forget
    }
    return Promise.all([drop('nalanda-scans'), drop('nalanda-stocktake')]);
  };

  // A signed-in page names its account's stamp. A different stamp from the one this device remembers means someone
  // else signed in: their predecessor's held scans go, unseen, before anything can show them.
  const stamp = document.body?.dataset.scanOwner;
  if (stamp) {
    let known;
    try {
      known = localStorage.getItem(OWNER_KEY);
    } catch {
      known = undefined; // storage disabled: nothing can be held for anyone (scan-queue.js refuses without a stamp)
    }
    if (known !== stamp) {
      dropQueue();
      try {
        localStorage.setItem(OWNER_KEY, stamp);
      } catch {
        // stays unowned, so nothing is held
      }
    }
  }

  // Logging out empties the queue and forgets the stamp before the form goes: the next person to sign in on this
  // device starts with nothing held. Bounded, so a stuck IndexedDB can't keep anyone signed in.
  document.querySelectorAll('form[action="/auth/logout"]').forEach((form) => {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      try {
        localStorage.removeItem(OWNER_KEY);
      } catch {
        // nothing stored, nothing to forget
      }
      Promise.race([dropQueue(), new Promise((resolve) => setTimeout(resolve, 1500))]).then(() => form.submit());
    });
  });

  // The service worker keeps the offline page and the scanner, never a page or an API answer (public/sw.js).
  // updateViaCache 'none': the browser checks sw.js itself on every visit, so a deploy's worker is never missed.
  // not in the static demo (ARCH.md §16 #89): nothing there to install or keep
  if ('serviceWorker' in navigator && !window.NALANDA_DEMO) {
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {
      // no worker (private mode, an old browser): everything works, just not offline
    });
  }
})();

document.addEventListener('DOMContentLoaded', () => {
  const tabs = document.querySelectorAll('.tab[data-tab]');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      tabs.forEach((t) => {
        t.classList.toggle('active', t === tab);
        t.setAttribute('aria-pressed', String(t === tab));
      });
      document.querySelectorAll('.tab-panel').forEach((panel) => {
        const active = panel.id === `tab-${tab.dataset.tab}`;
        panel.hidden = !active;
        panel.classList.toggle('active', active);
      });
    });
  });

  // A filter menu drops down from its button's left edge; one near the right of a phone's screen would hang off
  // it and scroll the whole page sideways, so it lines up with its button's right edge instead.
  document.addEventListener(
    'toggle',
    (e) => {
      const menu = e.target.matches?.('details.filter[open]') ? e.target.querySelector('.filter-menu') : null;
      if (!menu) return;
      menu.style.left = '';
      menu.style.right = '';
      if (menu.getBoundingClientRect().right > document.documentElement.clientWidth - 8) {
        menu.style.left = 'auto';
        menu.style.right = '0';
      }
    },
    true, // toggle doesn't bubble
  );

  // A shelf's filters: folded behind one button at every width (CSS folds them only with html.js, set in the <head>),
  // opened and closed here. aria-expanded says which, wherever the button shows.
  document.querySelectorAll('.filters-toggle[aria-controls]').forEach((button) => {
    const group = document.getElementById(button.getAttribute('aria-controls'));
    if (!group) return;
    button.addEventListener('click', () => {
      const open = !group.classList.contains('open');
      group.classList.toggle('open', open);
      button.setAttribute('aria-expanded', String(open));
    });
  });

  // Filter dropdowns close when clicking anywhere else (incl. opening another one).
  document.addEventListener('click', (e) => {
    document.querySelectorAll('details.filter[open]').forEach((d) => {
      if (!d.contains(e.target)) d.removeAttribute('open');
    });
  });

  // Table columns: a per-device display preference, so localStorage rather than the
  // server. The inline script in <head> has already applied the stored value before
  // paint; this only syncs the checkboxes to it and writes changes back.
  const columnsMenu = document.getElementById('columns-menu');
  if (columnsMenu) {
    const KEY = 'nalanda:hidden-columns';
    const boxes = [...columnsMenu.querySelectorAll('input[data-col]')];
    // never chosen on this device: a window under 1400px starts without Tags, as the <head> script does
    const fallback = () => (window.matchMedia?.('(max-width: 1399px)').matches ? 'tags' : '');
    const read = () => {
      let stored = null;
      try {
        stored = localStorage.getItem(KEY);
      } catch {
        // private mode, or storage disabled — the default for this width
      }
      return new Set((stored ?? fallback()).split(/\s+/).filter(Boolean));
    };

    const hidden = read();
    boxes.forEach((b) => {
      b.checked = !hidden.has(b.dataset.col);
    });

    columnsMenu.addEventListener('change', (e) => {
      if (!e.target.matches('input[data-col]')) return;
      const next = boxes.filter((b) => !b.checked).map((b) => b.dataset.col);
      const value = next.join(' ');
      document.documentElement.setAttribute('data-hide-cols', value);
      try {
        localStorage.setItem(KEY, value);
      } catch {
        // nothing to do — the column choice just won't outlive this page
      }
    });
  }

  // Bulk edit (ARCH.md §16 #47). The checkboxes and the bar are a plain form without this; it adds the count,
  // "select all on this page", Clear, and a tag field that's required when a tag action is chosen. The server
  // checks everything again — the cap, the action, and that only an admin deletes.
  const bulk = document.getElementById('bulk');
  if (bulk) {
    const picks = () => [...document.querySelectorAll('input.bulk-pick')];
    const alls = [...document.querySelectorAll('input[data-bulk-all]')];
    const count = bulk.querySelector('[data-bulk-count]');
    const clear = bulk.querySelector('[data-bulk-clear]');
    const apply = bulk.querySelector('button[type="submit"]');
    const action = bulk.querySelector('select[name="action"]');
    const tag = bulk.querySelector('input[name="tag"]');
    const max = Number(bulk.dataset.max) || Infinity;
    const sync = () => {
      const boxes = picks();
      const n = boxes.filter((b) => b.checked).length;
      // the bar's own sentences, in the page's language (data-msg-*), with the number filled in
      const say = (text, fallback) => (text || fallback).replace('{n}', String(n));
      count.textContent = n > max ? say(bulk.dataset.msgTooMany, '{n} selected — too many') : say(bulk.dataset.msgSelected, '{n} selected');
      alls.forEach((a) => {
        a.checked = n > 0 && n === boxes.length;
        a.indeterminate = n > 0 && n < boxes.length;
      });
      bulk.hidden = n === 0;
      if (apply) apply.disabled = n > max;
    };
    alls.forEach((a) => {
      a.hidden = false;
      a.closest('label')?.removeAttribute('hidden');
    });
    if (clear) clear.hidden = false;
    document.addEventListener('change', (e) => {
      if (e.target.matches('input[data-bulk-all]')) picks().forEach((b) => (b.checked = e.target.checked));
      if (e.target.matches('input.bulk-pick, input[data-bulk-all]')) sync();
    });
    clear?.addEventListener('click', () => {
      picks().forEach((b) => (b.checked = false));
      sync();
    });
    action?.addEventListener('change', () => {
      if (tag) tag.required = action.value.startsWith('tag-');
    });
    sync();
    // Back to this page, the browser may restore checked boxes after load, without a change event: count again then.
    window.addEventListener('pageshow', sync);
    window.addEventListener('load', sync);
  }

  // Select, over a shelf's covers on a touch screen: brings out the checkboxes a mouse finds by hovering (app.css), and
  // pressed again puts them away — and what was ticked with them, or they would come straight back.
  const pickMode = document.querySelector('[data-pick-mode]');
  const pickGrid = document.querySelector('.pick-grid');
  if (pickMode && pickGrid) {
    pickMode.hidden = false;
    pickMode.addEventListener('click', () => {
      const on = pickMode.getAttribute('aria-pressed') !== 'true';
      pickMode.setAttribute('aria-pressed', String(on));
      pickGrid.toggleAttribute('data-selecting', on);
      if (!on) bulk?.querySelector('[data-bulk-clear]')?.click();
    });
  }

  // The cover that travels to its item's page (app.css, @view-transition). Every same-origin navigation starts a
  // transition; only one that follows a press on a cover keeps it.
  let pressed = null;
  document.addEventListener('click', (e) => {
    const card = e.target.closest?.('a.item-card');
    pressed = card ? { path: new URL(card.href).pathname, cover: card.querySelector('.item-cover') } : null;
  });
  window.addEventListener('pageswap', (e) => {
    if (!e.viewTransition) return;
    const to = e.activation?.entry?.url;
    if (pressed?.cover && to && new URL(to).pathname === pressed.path) {
      const { cover } = pressed;
      cover.style.viewTransitionName = 'cover';
      e.viewTransition.finished.finally(() => (cover.style.viewTransitionName = '')); // Back may bring this page as it was
    } else e.viewTransition.skipTransition();
  });

  // The sidebar's sections (ARCH.md §16 #62) open and close natively — they're <details>. This only remembers
  // which ones the member opened, in a small `nav` cookie the server reads to render them open: the first paint is
  // already right, with nothing to restore after load. A section open only because it holds the current page is
  // never written down: only a click on its header counts (Enter and Space on a focused <summary> click it too).
  document.getElementById('sidebar')?.addEventListener('click', (e) => {
    const summary = e.target.closest('summary');
    const section = summary?.parentElement;
    if (!section || !section.matches('details.nav-section[data-nav]') || summary !== section.firstElementChild) return;
    const opening = !section.open; // the click runs before the <details> toggles
    const kept = new Set(
      ((document.cookie.match(/(?:^|;\s*)nav=([^;]*)/) || [])[1] || '').split('.').filter((id) => /^[a-z]+$/.test(id)),
    );
    if (opening) kept.add(section.dataset.nav);
    else kept.delete(section.dataset.nav);
    const value = [...kept].slice(0, 8).join('.');
    const secure = location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = value
      ? `nav=${value}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`
      : `nav=; Path=/; Max-Age=0; SameSite=Lax${secure}`;
  });

  // The phone drawer. aria-expanded follows it, so a screen reader hears whether the menu is open; while closed,
  // CSS keeps it out of the tab order and the accessibility tree (visibility: hidden, after the slide).
  const navToggle = document.getElementById('nav-toggle');
  if (navToggle) {
    const isOpen = () => document.body.classList.contains('nav-open');
    const setOpen = (open) => {
      document.body.classList.toggle('nav-open', open);
      navToggle.setAttribute('aria-expanded', String(open));
    };
    navToggle.addEventListener('click', () => setOpen(!isOpen()));
    document.getElementById('sidebar')?.addEventListener('click', (e) => {
      if (e.target.closest('a, button')) setOpen(false);
    });
    // A tap on the dimmed page beside the open drawer closes it.
    document.addEventListener('click', (e) => {
      if (!isOpen() || e.target.closest('#sidebar, #nav-toggle')) return;
      setOpen(false);
    });
    // Escape closes it too, handing focus back to the button that opened it.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !isOpen()) return;
      setOpen(false);
      navToggle.focus();
    });
  }
});

// An htmx swap replaces what had focus. htmx puts focus back on an element with the same id; anything else (a
// Finish button that became Read again, say) would leave keyboard focus on <body>, back at the top of the page.
// Then the swapped region itself takes focus, so Tab carries on from where the person was.
document.addEventListener('htmx:afterSettle', (e) => {
  const active = document.activeElement;
  if (active && active !== document.body) return;
  const id = e.detail.target && e.detail.target.id;
  const region = id ? document.getElementById(id) : null;
  if (!region) return;
  if (!region.hasAttribute('tabindex')) {
    region.setAttribute('tabindex', '-1');
    region.setAttribute('data-focus-landing', '');
  }
  region.focus({ preventScroll: true });
});

// "Refresh from Discogs" and "Refresh from BGG" (ARCH.md §16 #55, #60) swap their section in place and say the result
// in a live region that stays on the page, named by the form's data-refresh-status. While the request is out, that
// region says so ("Asking Discogs…", the form's own fixed words). A request that ends without an answer to swap — a
// 500, no connection, aborted, timed out — swaps nothing, so without this the button would come back with nothing
// said and "Asking…" left standing: the region gets a fixed sentence, never the answer's body.
// The button is disabled while it waits. A browser then drops focus from it — to <body>, or, when a second click lands
// on the disabled button, to the nearest focusable ancestor (<main>, a landing place with tabindex=-1). Once the answer
// is in, the button pressed gets focus back, unless the person has since put focus somewhere else themselves (a
// control, a link: anything that isn't a tabindex=-1 landing place). Scoped to these forms; other htmx buttons are
// unchanged.
(() => {
  const statusOf = (e) => {
    const form = e.detail && e.detail.elt && e.detail.elt.closest ? e.detail.elt.closest('form[data-refresh-status]') : null;
    const status = form ? document.getElementById(form.dataset.refreshStatus) : null;
    return status ? { form, status } : null;
  };
  let pressed = null; // the button that had focus when its request went out
  let movedAway = false; // focus since put somewhere of the person's choosing, outside the form
  const landing = (el) => !el || el === document.body || el.getAttribute('tabindex') === '-1';
  document.addEventListener('focusin', (e) => {
    if (pressed && !pressed.form?.contains(e.target) && !landing(e.target)) movedAway = true;
  });
  document.addEventListener('htmx:beforeRequest', (e) => {
    const found = statusOf(e);
    if (!found) return;
    const button = found.form.querySelector('button');
    pressed = button && document.activeElement === button ? button : null;
    movedAway = false;
    if (found.form.dataset.refreshBusy) found.status.textContent = found.form.dataset.refreshBusy;
  });
  // after htmx has swapped (or not) and re-enabled the button, before the page-wide afterSettle handler above
  document.addEventListener('htmx:afterRequest', (e) => {
    const found = statusOf(e);
    if (!found) return;
    if (pressed && pressed.isConnected && !movedAway && !found.form.contains(document.activeElement)) {
      pressed.focus({ preventScroll: true });
    }
    pressed = null;
  });
  const failed = (e) => {
    const found = statusOf(e);
    if (!found) return;
    found.status.textContent = 'Something went wrong — try again.';
    e.preventDefault(); // said here, so not again in the page's own message region below (§16 #65)
  };
  for (const type of ['htmx:responseError', 'htmx:sendError', 'htmx:sendAbort', 'htmx:timeout']) {
    document.addEventListener(type, failed);
  }
})();

// Every other htmx control (ARCH.md §16 #65). htmx swaps nothing when a request fails — a 4xx or 5xx, or no answer at
// all — so without this Played, Finish, the Holding toggle, Another and the rest would silently do nothing. The page's
// one message region (#app-status, rendered by the layout after <main>) says what happened in a fixed sentence chosen
// by the kind of failure: never the answer's body, never the URL. A control with its own status says it there
// instead: its handler, on the document, runs first and calls preventDefault(), and this one — on the window, so it
// runs after every handler on the document — leaves that failure alone. The next request that succeeds empties the
// region. htmx itself re-enables the control and drops its htmx-request class; the button pressed gets focus back if
// the browser dropped it to <body> while it was disabled.
(() => {
  const SAY = {
    network: 'Couldn’t reach Nalanda — check your connection and try again.',
    server: 'Something went wrong — try again.',
    origin: 'Nalanda couldn’t tell that came from this page — reload it and try again.',
    refused: 'You can’t do that here.',
    gone: 'That’s no longer here — reload the page.',
    other: 'That didn’t go through — reload the page and try again.',
  };
  const kindOf = (xhr) => {
    const status = xhr ? xhr.status : 0;
    if (status >= 500) return 'server';
    // the CSRF check's refusal says which it is in a header (src/index.ts): only its value picks a sentence
    if (status === 403) return xhr.getResponseHeader('X-Nalanda-Refused') === 'origin' ? 'origin' : 'refused';
    if (status === 404 || status === 410) return 'gone';
    return 'other';
  };

  let again = 0;
  const say = (text) => {
    const region = document.getElementById('app-status');
    if (!region) return;
    clearTimeout(again);
    if (region.textContent !== text) {
      region.textContent = text;
      return;
    }
    // the same sentence twice is still news: empty the region, then say it again, so a screen reader hears it
    region.textContent = '';
    again = setTimeout(() => {
      region.textContent = text;
    }, 150);
  };
  const clear = () => {
    const region = document.getElementById('app-status');
    clearTimeout(again);
    if (region && region.textContent) region.textContent = '';
  };

  window.addEventListener('htmx:responseError', (e) => {
    if (!e.defaultPrevented) say(SAY[kindOf(e.detail && e.detail.xhr)]);
  });
  const unreached = (e) => {
    if (!e.defaultPrevented) say(SAY.network);
  };
  window.addEventListener('htmx:sendError', unreached);
  window.addEventListener('htmx:timeout', unreached);

  const pressed = new WeakMap(); // the element a request went out from → what had focus in it then
  window.addEventListener('htmx:beforeRequest', (e) => {
    const elt = e.detail && e.detail.elt;
    const active = document.activeElement;
    if (elt && active && active !== document.body && elt.contains(active)) pressed.set(elt, active);
  });
  window.addEventListener('htmx:afterRequest', (e) => {
    const elt = e.detail && e.detail.elt;
    if (e.detail && e.detail.successful === true) clear();
    const button = elt ? pressed.get(elt) : null;
    if (elt) pressed.delete(elt);
    if (e.detail && e.detail.successful === true) return; // a swap: the afterSettle handler above looks after focus
    // dropped to <body> when the button was disabled, or to <main> by a second click on it while it was
    const active = document.activeElement;
    const dropped = !active || active === document.body || active === document.getElementById('main');
    if (button && button.isConnected && dropped) button.focus({ preventScroll: true });
  });

  // An HX-Redirect (a lapsed session sent to log in, src/index.ts) leaves this page with its control still disabled
  // and busy: htmx keeps it so while the browser navigates. Back to it from the browser's page cache, it would stay
  // stuck, so the page loads again instead — as it is now, or the login page again if still signed out.
  let redirected = false;
  window.addEventListener('htmx:beforeOnLoad', (e) => {
    const xhr = e.detail && e.detail.xhr;
    if (xhr && xhr.getResponseHeader('HX-Redirect')) redirected = true;
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted && redirected) location.reload();
  });
})();

// ── a request on its way (ARCH.md §16 #105) ──
// Whatever sends something is idle or pending, and the page shows which: the form or button a request went out from
// carries aria-busy="true" until its answer is in, and the stylesheet draws a moving sheen across its button. On a
// slow connection a tap otherwise looks like nothing for seconds, and gets tapped again. One state, one attribute,
// read the same way by the stylesheet, a screen reader, a test and an agent driving the page.
// - htmx: from htmx:beforeRequest to htmx:afterRequest; an answer that swaps the element out takes the attribute with
//   it. htmx itself doesn't drop a second request from the same element: it queues it and sends it after the first
//   (its default sync is "queue last"), so a double tap on Look up asked the providers twice. While pending, the same
//   request again — the same form values, or the same button — is dropped at htmx:confirm, before htmx queues it; a
//   form sent with different values (a new search) still goes, after the first, as before.
// - a plain POST form: from its submit until the next page arrives, and a second submit meanwhile is refused — a
//   double tap on Save must not send two. Only submits nothing else has cancelled (the logout form posts itself after
//   emptying the scan queue; htmx cancels its own). Back from the page cache, every form is idle again; and after
//   PLAIN_WAIT a form still waiting may go again, in case its answer never replaced the page.
(() => {
  const PLAIN_WAIT = 20000;
  const busy = (el, on) => {
    if (!el) return;
    if (on) el.setAttribute('aria-busy', 'true');
    else el.removeAttribute('aria-busy');
  };
  // what someone pressed — never a poll (the pairing page asks every 2 s), whose busy flag would only hold back the
  // live region beside it
  const sender = (e) => {
    const elt = e.detail && e.detail.elt;
    if (!elt || !elt.matches || !elt.matches('form, button, a')) return null;
    return /\bevery\b/.test(elt.getAttribute('hx-trigger') || '') ? null : elt;
  };
  // what else is busy with an element (a submitter outside its form, form="…"), and its backstop timer
  const alsoBusy = new WeakMap();
  const timers = new WeakMap();
  const release = (el) => {
    busy(el, false);
    el.querySelectorAll('[aria-busy]').forEach((b) => busy(b, false));
    busy(alsoBusy.get(el), false);
    alsoBusy.delete(el);
    clearTimeout(timers.get(el));
    timers.delete(el);
  };

  // what a request carries: a form's values, or nothing more than the element itself
  const sent = new WeakMap();
  const signature = (elt) => {
    if (!(elt instanceof HTMLFormElement)) return '';
    try {
      return new URLSearchParams(new FormData(elt)).toString();
    } catch {
      return String(Math.random()); // a form FormData can't read (a file field): never taken for a repeat
    }
  };
  document.addEventListener('htmx:confirm', (e) => {
    const elt = sender(e);
    if (elt && elt.getAttribute('aria-busy') === 'true' && sent.get(elt) === signature(elt)) e.preventDefault();
  });
  document.addEventListener('htmx:beforeRequest', (e) => {
    const elt = sender(e);
    if (!elt) return;
    busy(elt, true);
    sent.set(elt, signature(elt));
    // a form's request shows on the button pressed, when there was one
    const pressed = e.detail.requestConfig && e.detail.requestConfig.triggeringEvent && e.detail.requestConfig.triggeringEvent.submitter;
    if (pressed && elt.contains(pressed)) busy(pressed, true);
  });
  document.addEventListener('htmx:afterRequest', (e) => {
    const elt = sender(e);
    if (elt) release(elt);
  });

  window.addEventListener('submit', (e) => {
    const form = e.target;
    if (e.defaultPrevented || !(form instanceof HTMLFormElement)) return;
    if ((form.getAttribute('method') || '').toLowerCase() !== 'post') return;
    const target = form.getAttribute('target'); // the attribute: a field named `target` shadows form.target
    if (target && target !== '_self') return;
    if (form.getAttribute('aria-busy') === 'true') {
      e.preventDefault(); // already on its way
      return;
    }
    busy(form, true);
    busy(e.submitter, true);
    if (e.submitter && !form.contains(e.submitter)) alsoBusy.set(form, e.submitter);
    timers.set(form, setTimeout(() => release(form), PLAIN_WAIT));
  });
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) document.querySelectorAll('form[aria-busy]').forEach(release);
  });
})();

// ── a cover from the camera (ARCH.md §16 #73): shrink the picture here, before it's sent ──
// The Worker never resizes an image (10 ms CPU), and a phone's photo is 3–12 MB. So a file picked into a
// [data-resize="cover"] field is redrawn at most 1200 px on its long side as a JPEG and put back into the field, which
// the form then sends as any file. A browser that can't (no canvas, no DataTransfer, an odd file) sends the original,
// and the server's size limit decides. The person still presses the button: nothing is sent on its own.
(() => {
  const MAX = 1200;
  const QUALITY = 0.85;
  const load = (file) =>
    'createImageBitmap' in window
      ? createImageBitmap(file, { imageOrientation: 'from-image' }) // EXIF orientation applied, as a viewer would
      : new Promise((resolve, reject) => {
          const img = new Image();
          const url = URL.createObjectURL(file);
          img.onload = () => (URL.revokeObjectURL(url), resolve(img));
          img.onerror = () => (URL.revokeObjectURL(url), reject(new Error('not an image')));
          img.src = url;
        });
  const shrink = async (file) => {
    const img = await load(file);
    const w = img.width || img.naturalWidth;
    const h = img.height || img.naturalHeight;
    const scale = Math.min(1, MAX / Math.max(w, h));
    if (scale === 1 && file.size < 600 * 1024 && file.type === 'image/jpeg') return null; // small enough as it is
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    if (img.close) img.close();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', QUALITY));
    if (!blob) return null;
    return new File([blob], (file.name || 'cover').replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' });
  };
  document.addEventListener('change', async (e) => {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || input.type !== 'file' || input.dataset.resize !== 'cover') return;
    const file = input.files && input.files[0];
    if (!file || !/^image\//.test(file.type) || typeof DataTransfer === 'undefined') return;
    try {
      const smaller = await shrink(file);
      if (!smaller) return;
      const dt = new DataTransfer();
      dt.items.add(smaller);
      input.files = dt.files;
    } catch {
      /* the original goes as it is */
    }
  });
})();

// ── Print (ARCH.md §16 #110) ──
// A catalogue card's or a sheet of bookplates' Print button: the browser's own print, from a listener — never an
// inline handler. app.css shows the button only under html.js, and its print rules strip the page to the sheet.
document.addEventListener('click', (e) => {
  if (e.target instanceof Element && e.target.closest('button[data-print]')) window.print();
});

// ── "Held as" follows the Type select (ARCH.md §16 #75) ──
// The item form renders one formats group per kind; only the chosen kind's shows. Without script every group shows,
// each labelled with its kind, and the server keeps only the chosen kind's codes anyway.
(() => {
  const select = document.querySelector('form.form-card select[name="mediaType"]');
  const groups = document.querySelectorAll('.formats-fields fieldset[data-formats-kind]');
  if (!select || !groups.length) return;
  const show = () => groups.forEach((g) => (g.hidden = g.dataset.formatsKind !== select.value));
  select.addEventListener('change', show);
  show();
})();
