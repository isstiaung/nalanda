// What must run before the first paint, and before anyone can press a button — so it is the one script the app's
// <head> loads without `defer`. It was inline in the layout until the Content-Security-Policy (ARCH.md §16 #118):
// no page carries a script of its own any more, so it is a file, same-origin, and small enough to block on.

// ── <html class="js">, and the item table's columns ──
// Before paint, not in app.js (which is deferred): a deferred script would let the full table render first and then
// visibly drop columns. Until someone picks columns on this device, a window under 1400px wide starts without Tags, so
// the table fits beside the sidebar; Columns shows it again (app.js keeps the same default). The class marks that a
// script is here: what folds away on a phone — a shelf's filters — folds only where one can unfold it, and is folded
// from the first paint.
document.documentElement.classList.add('js');
(function () {
  var h = null;
  try {
    h = localStorage.getItem('nalanda:hidden-columns');
  } catch (e) {
    /* storage refused: the default below */
  }
  if (h === null && window.matchMedia && matchMedia('(max-width: 1399px)').matches) h = 'tags';
  if (h) document.documentElement.setAttribute('data-hide-cols', h);
})();

// ── confirmation prompts ──
// Their text lives in a data-confirm attribute, never in an inline handler: a name someone typed must stay text, and
// the browser decodes HTML escapes back into quotes before it runs inline code — a shelf named x'); … would run as
// script for whoever pressed Delete. Here rather than in the deferred app.js, so a quick tap on a destructive button
// can't beat the listener.
(function () {
  // A refusal also stops the event: htmx submits from its own listener on the form, which ignores a cancelled
  // default. Capturing at the document runs first, so a stopped event never reaches it.
  function no(e) {
    e.preventDefault();
    e.stopImmediatePropagation();
  }
  document.addEventListener(
    'submit',
    function (e) {
      var f = e.target;
      if (f && f.dataset && f.dataset.confirm && !confirm(f.dataset.confirm)) no(e);
    },
    true,
  );
  document.addEventListener(
    'click',
    function (e) {
      var b = e.target && e.target.closest ? e.target.closest('button[data-confirm]') : null;
      if (b && !confirm(b.dataset.confirm)) no(e);
    },
    true,
  );
})();
