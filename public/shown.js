// What a page asks of the server once it has been shown (ARCH.md §16 #120). A GET changes nothing — not what you
// have seen, not what has been fetched from the households you are connected to — so the pages that used to do that
// as they were opened carry a small form instead (form[data-shown-post]), and this sends it: ONE same-origin POST a
// page, when the page is first visible (a tab opened in the background waits until it is looked at). The answer is
// the unread counts as they now stand, and the badges in the sidebar and the phone's bar are set to them.
// Without JavaScript the form's own button, inside <noscript>, sends the same POST.
(() => {
  const forms = document.querySelectorAll('form[data-shown-post]');
  if (!forms.length || !window.fetch || !window.URLSearchParams) return;
  // one variable for the script's own state, mirrored on <html> (docs/state-machines.md): waiting → sent → done | failed
  let state = 'waiting';
  const set = (next) => {
    state = next;
    document.documentElement.dataset.shown = next;
  };

  function badge(el, now, label) {
    if (!now || !now.count) {
      el.remove();
      return;
    }
    // the count is the badge's first text node: the section's total keeps its hidden " unread" after it
    if (el.firstChild && el.firstChild.nodeType === 3) el.firstChild.nodeValue = now.text;
    else el.insertBefore(document.createTextNode(now.text), el.firstChild);
    if (label) el.setAttribute('aria-label', label);
  }

  function badges(unread) {
    if (!unread) return;
    for (const kind of ['notifications', 'feed']) {
      const now = unread[kind];
      if (!now) continue;
      const href = kind === 'feed' ? '/feed' : '/notifications';
      for (const el of document.querySelectorAll(`a.nav-link[href="${href}"] .nav-unread`)) badge(el, now, now.label);
      for (const el of document.querySelectorAll(`a.mobile-unread[href="${href}"]`)) badge(el, now, now.mobile);
    }
    for (const el of document.querySelectorAll('.nav-summary-unread')) badge(el, unread.total, null);
  }

  async function send() {
    if (state !== 'waiting' || document.visibilityState !== 'visible') return;
    set('sent');
    document.removeEventListener('visibilitychange', send);
    let ok = true;
    for (const form of forms) {
      try {
        const res = await fetch(form.action, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          body: new URLSearchParams(new FormData(form)),
        });
        if (!res.ok) throw new Error(String(res.status));
        badges((await res.json()).unread);
      } catch {
        ok = false; // the page still reads; the next visit asks again
      }
    }
    set(ok ? 'done' : 'failed');
  }

  set('waiting');
  document.addEventListener('visibilitychange', send);
  send();
})();
