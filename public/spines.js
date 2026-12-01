// The spine view's colours (ARCH.md §16 #109). The server draws every spine in one of six tones chosen from the
// item's id; this gives a spine the colour of its own cover instead. The Worker can't look at an image inside its
// 10 ms, so the browser does: each cover (same-origin, /covers/<key>) is drawn small onto a canvas, its commonest
// colour becomes the spine's, and the title's ink is whichever of the ledger's two inks reads against it — the
// contrast is worked out (WCAG's formula), and a colour neither ink reaches 4.5:1 on is moved until one does.
//
// The answer is kept in localStorage under the cover's key — a random UUID that names nothing — so a shelf seen
// before is coloured without fetching a single cover. Only colours change here: a spine's size is the server's, so
// nothing on the page moves when a colour arrives. Without this script, or for an item with no cover, the tones stay.
(function () {
  var PREFIX = 'nalanda:spine:';
  var KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  var HEX = /^[0-9a-f]{6}$/;
  var AA = 4.5; // WCAG 2.2 AA for text of a spine title's size
  var INK = [34, 29, 20]; // lampblack: --ink on the palm leaf
  var LEAF = [253, 250, 241]; // --surface on the palm leaf
  var SIDE = 24; // the cover is sampled at 24 × 24: 576 pixels say what colour a cover is
  var AT_ONCE = 3; // covers fetched at a time

  function channel(v) {
    var s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  }

  /** WCAG relative luminance of [r, g, b]. */
  function luminance(c) {
    return 0.2126 * channel(c[0]) + 0.7152 * channel(c[1]) + 0.0722 * channel(c[2]);
  }

  /** WCAG contrast ratio of two colours, 1 to 21. */
  function contrast(a, b) {
    var la = luminance(a);
    var lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  /**
   * The spine's two colours from a cover's: the ink that reads better on it, and the colour itself — moved away from
   * that ink, a twelfth of the way to black or white at a time, until the pair reaches AA. A mid grey is the only
   * kind of colour that needs moving; twelve steps reach black or white, where either ink passes.
   */
  function pair(colour) {
    var bg = [colour[0], colour[1], colour[2]];
    var light = contrast(bg, LEAF) >= contrast(bg, INK);
    var ink = light ? LEAF : INK;
    var to = light ? 0 : 255;
    for (var step = 0; step < 12 && contrast(bg, ink) < AA; step++) {
      for (var i = 0; i < 3; i++) bg[i] = Math.round(bg[i] + (to - bg[i]) / (12 - step));
    }
    return { bg: bg, ink: ink };
  }

  /**
   * The commonest colour among RGBA pixels: each pixel falls into one of 512 boxes (three bits a channel), and the
   * fullest box answers with the average of what fell into it. A see-through pixel is no colour. Null when there is
   * nothing to count.
   */
  function dominant(data) {
    var boxes = {};
    var best = null;
    for (var i = 0; i + 3 < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      var k = ((data[i] >> 5) << 6) | ((data[i + 1] >> 5) << 3) | (data[i + 2] >> 5);
      var box = boxes[k] || (boxes[k] = [0, 0, 0, 0]);
      box[0] += data[i];
      box[1] += data[i + 1];
      box[2] += data[i + 2];
      box[3]++;
      if (!best || box[3] > best[3]) best = box;
    }
    return best ? [Math.round(best[0] / best[3]), Math.round(best[1] / best[3]), Math.round(best[2] / best[3])] : null;
  }

  function hex(c) {
    return c
      .map(function (v) {
        return (v < 16 ? '0' : '') + v.toString(16);
      })
      .join('');
  }

  function unhex(s) {
    return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
  }

  // for test/spines.spec.ts, which runs the arithmetic with no page around it
  window.nalandaSpines = { contrast: contrast, pair: pair, dominant: dominant, hex: hex, unhex: unhex, AA: AA };

  function remembered(key) {
    try {
      var v = localStorage.getItem(PREFIX + key);
      return v && HEX.test(v) ? unhex(v) : null;
    } catch (e) {
      return null; // a private window, storage turned off: sample again
    }
  }

  function remember(key, colour) {
    try {
      localStorage.setItem(PREFIX + key, hex(colour));
    } catch (e) {
      // full or refused: the colour still shows, and is sampled again next time
    }
  }

  /** Colours only, through the two properties app.css reads — never a size. */
  function paint(spines, colour) {
    var p = pair(colour);
    spines.forEach(function (el) {
      el.style.setProperty('--spine-bg', '#' + hex(p.bg));
      el.style.setProperty('--spine-ink', '#' + hex(p.ink));
      el.setAttribute('data-spine-colour', 'cover');
    });
  }

  function sample(img) {
    try {
      var canvas = document.createElement('canvas');
      canvas.width = SIDE;
      canvas.height = SIDE;
      var ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, SIDE, SIDE);
      return dominant(ctx.getImageData(0, 0, SIDE, SIDE).data);
    } catch (e) {
      return null; // a canvas the browser won't let be read: the tone stays
    }
  }

  // every spine with a cover, by key: two copies of one cover are one fetch
  var byKey = {};
  var waiting = [];
  var spines = document.querySelectorAll('a.spine[data-cover]');
  for (var n = 0; n < spines.length; n++) {
    var key = spines[n].getAttribute('data-cover');
    if (!key || !KEY.test(key)) continue;
    if (!byKey[key]) {
      byKey[key] = [];
      waiting.push(key);
    }
    byKey[key].push(spines[n]);
  }

  function next() {
    var key = waiting.shift();
    if (!key) return;
    var known = remembered(key);
    if (known) {
      paint(byKey[key], known);
      next();
      return;
    }
    var img = new Image();
    img.decoding = 'async';
    img.onload = function () {
      var colour = sample(img);
      if (colour) {
        remember(key, colour);
        paint(byKey[key], colour);
      }
      next();
    };
    img.onerror = next; // a cover that is gone: the tone stays
    img.src = '/covers/' + key;
  }

  for (var w = 0; w < AT_ONCE; w++) next();
})();
