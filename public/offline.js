// The offline page's own wiring (public/offline.html, ARCH.md §16 #48) — a file rather than a script in the page,
// so the page's Content-Security-Policy needs no exception for it (§16 #118; its header is in public/_headers).
// Wires the page to the queue: the count, the typed box, and a way back once the signal returns. Deferred
// scripts have run by DOMContentLoaded, so the queue and the scanner are both there.
document.addEventListener('DOMContentLoaded', function () {
  var queue = window.nalandaScanQueue;
  var countEl = document.getElementById('offline-count');
  var showCount = function () {
    if (queue) queue.count().then(function (n) { countEl.textContent = String(n); }, function () {});
  };
  if (!queue || !queue.mine()) {
    document.getElementById('offline-nobody').hidden = false;
    document.getElementById('offline-scan').hidden = true;
  }
  showCount();
  document.addEventListener('nalanda:held', showCount);
  document.getElementById('offline-type').addEventListener('submit', function (e) {
    e.preventDefault();
    var input = e.target.elements.barcode;
    if (window.nalandaHoldScan && input.value.trim()) {
      window.nalandaHoldScan(input.value.trim());
      input.value = '';
    }
  });
  var online = function () { document.getElementById('offline-online').hidden = !navigator.onLine; };
  window.addEventListener('online', online);
  window.addEventListener('offline', online);
});
