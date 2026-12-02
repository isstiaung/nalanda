// The command palette (ARCH.md §16 #111): one key to jump to an item, a shelf, a tag, a creator, a series or one of
// the app's pages. The layout renders the dialog closed on every signed-in page (src/views/palette.tsx), already
// holding the pages; htmx asks GET /palette as the field is typed in (the form's own hx-* attributes) and app.js marks
// that form aria-busy while a request is out. This file opens and closes it and is the keyboard's half of the
// WAI-ARIA combobox: focus stays in the field, the arrow keys move aria-activedescendant over the options — each a
// real link — and Enter follows the one it names.
//
// It opens with Ctrl+K or ⌘K anywhere, with "/" when focus is not in a field (and that key can be switched off in the
// dialog, kept on this device), and from the buttons in the sidebar and the phone's bar. Those are served as links to
// /search and stay links where this file doesn't run or <dialog> is missing; here they become buttons.
//
// Its state is one variable, `state` — closed or open, and when open, what had focus — mirrored as the dialog's
// data-state (§16 #105). Everything else is read from the page: the options are whatever the list holds now.
(() => {
  const dialog = document.getElementById('palette');
  if (!dialog || typeof dialog.showModal !== 'function') return;
  const form = dialog.querySelector('form');
  const input = document.getElementById('palette-input');
  const results = document.getElementById('palette-results');
  const status = document.getElementById('palette-status');
  const slash = document.getElementById('palette-slash');
  if (!form || !input || !results || !status) return;

  const SLASH_KEY = 'nalanda:palette-slash';
  const slashOn = () => {
    try {
      return localStorage.getItem(SLASH_KEY) !== 'off';
    } catch {
      return true;
    }
  };

  /** @type {{ is: 'closed' } | { is: 'open', returnTo: Element | null }} */
  let state = { is: 'closed' };
  const become = (next) => {
    state = next;
    dialog.dataset.state = next.is;
  };

  // the list as served — the app's pages — put back each time the dialog closes, so it opens on them with no request
  const pages = [...results.childNodes].map((node) => node.cloneNode(true));

  const list = () => document.getElementById('palette-list');
  const options = () => [...results.querySelectorAll('[role="option"]')];
  const chosen = () => results.querySelector('[role="option"][aria-selected="true"]');
  const choose = (option) => {
    for (const o of options()) o.setAttribute('aria-selected', o === option ? 'true' : 'false');
    if (option) {
      input.setAttribute('aria-activedescendant', option.id);
      option.scrollIntoView({ block: 'nearest' });
    } else {
      input.removeAttribute('aria-activedescendant');
    }
  };
  const step = (by) => {
    const all = options();
    if (!all.length) return;
    const at = all.indexOf(chosen());
    choose(all[(at + by + all.length) % all.length] || all[0]);
  };

  // A phone's keyboard covers the bottom of the screen without resizing the page: the dialog is kept inside what is
  // still in view (the stylesheet reads --palette-vh), so the results stay above the keyboard.
  const fit = () => {
    if (state.is !== 'open') return;
    const view = window.visualViewport;
    dialog.style.setProperty('--palette-vh', `${Math.round(view ? view.height : window.innerHeight)}px`);
  };
  if (window.visualViewport) window.visualViewport.addEventListener('resize', fit);

  const open = () => {
    finish(); // a close the browser hasn't told of yet
    if (state.is === 'open') return;
    const active = document.activeElement;
    become({ is: 'open', returnTo: active && active !== document.body ? active : null });
    if (slash) slash.checked = slashOn();
    dialog.showModal();
    fit();
    input.focus();
    choose(options()[0]);
  };
  // However it closed — Escape, the Close button, a click outside, Ctrl+K again — the list goes back to the pages
  // and focus goes back where it was. The browser tells of a close in a task of its own, a moment after the dialog
  // has shut: until then `state` would still say open, and a key pressed in that moment would be read wrongly. So a
  // close of ours is finished at once, and the event finishes only the browser's own (Escape).
  const finish = () => {
    if (state.is !== 'open') return;
    const returnTo = state.returnTo;
    become({ is: 'closed' });
    if (window.htmx) window.htmx.trigger(form, 'htmx:abort'); // an answer still on its way has nowhere to go
    input.value = '';
    input.removeAttribute('aria-activedescendant');
    status.textContent = '';
    results.replaceChildren(...pages.map((node) => node.cloneNode(true)));
    // Opened from the phone's drawer, which shut on that tap (app.js) and is sliding out of reach: the bar's button
    // takes focus instead. On a wide screen the bar isn't drawn, and the sidebar's button is where focus was.
    const bar = document.querySelector('.mobile-bar [data-palette-open]');
    const inShutDrawer = returnTo && returnTo.closest('#sidebar') && !document.body.classList.contains('nav-open') && bar && bar.getClientRects().length > 0;
    const to = inShutDrawer ? bar : returnTo;
    if (to && to.isConnected && typeof to.focus === 'function') to.focus();
  };
  const close = () => {
    if (state.is !== 'open') return;
    dialog.close();
    finish();
  };
  // the event of a close of ours can arrive after the dialog has been opened again: only a shut dialog is finished
  dialog.addEventListener('close', () => {
    if (!dialog.open) finish();
  });
  // Escape: the dialog is shut by the time its close event comes, so anything read in between goes by the dialog itself
  const isOpen = () => state.is === 'open' && dialog.open;

  // links navigate, buttons act: with the dialog here to open, each opener is a button
  const mac = /Mac|iPhone|iPad/.test(navigator.platform || '');
  for (const link of document.querySelectorAll('a[data-palette-open]')) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = link.className;
    button.dataset.paletteOpen = '';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-keyshortcuts', 'Control+K Meta+K');
    const label = link.getAttribute('aria-label');
    if (label) button.setAttribute('aria-label', label);
    button.append(...link.childNodes);
    const kbd = button.querySelector('kbd');
    if (kbd && mac) kbd.textContent = '⌘K';
    link.replaceWith(button);
  }

  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (!target) return;
    if (target.closest('[data-palette-open]')) {
      e.preventDefault();
      open();
    } else if (target.closest('[data-palette-close]') || target === dialog) {
      // the dialog itself is only ever the click's target on its backdrop: its contents fill it edge to edge
      close();
    } else if (state.is === 'open' && dialog.contains(target) && !target.closest('a, button, input, label')) {
      // a click on the dialog's own surface takes focus from the field, and typing would then go nowhere
      input.focus();
    }
  });

  const typing = (el) =>
    el instanceof Element && (el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null || el.isContentEditable === true);

  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && typeof e.key === 'string' && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (isOpen()) close();
      else open();
      return;
    }
    // a single character opens it only outside a field — it is typed as itself in one — and only while switched on
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isOpen() && !typing(e.target) && slashOn()) {
      e.preventDefault();
      open();
    }
  });

  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      step(e.key === 'ArrowDown' ? 1 : -1);
    }
  });

  // Enter follows the chosen option — unless the list is a keystroke behind the field (its answer hasn't come), when
  // the form simply submits: the search page, for exactly what was typed.
  form.addEventListener('submit', (e) => {
    const option = chosen();
    const current = list();
    if (!option || !current || current.dataset.q !== input.value.trim()) return;
    e.preventDefault();
    close();
    window.location.assign(option.href);
  });

  if (slash) {
    slash.addEventListener('change', () => {
      try {
        if (slash.checked) localStorage.removeItem(SLASH_KEY);
        else localStorage.setItem(SLASH_KEY, 'off');
      } catch {
        // no storage (a private window): nothing to keep it in
      }
    });
  }

  // a new list: its first option is the chosen one, and the live region says how many there are
  document.addEventListener('htmx:afterSettle', (e) => {
    if (e.detail.target !== results || state.is !== 'open') return;
    choose(options()[0]);
    const current = list();
    status.textContent = current ? current.dataset.status || '' : '';
  });

  // A request that fails swaps nothing. The page's own message region (#app-status) is behind the open dialog, inert
  // and out of sight, so the failure is said here, in the dialog's fixed sentence — and not again there (§16 #65).
  const failed = (e) => {
    if (!e.detail || e.detail.elt !== form) return;
    status.textContent = dialog.dataset.failed || '';
    e.preventDefault();
  };
  for (const type of ['htmx:responseError', 'htmx:sendError', 'htmx:timeout']) document.addEventListener(type, failed);
})();
