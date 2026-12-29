/* A DAI address is the prefix "dai" plus 40 hex symbols.
 * The map is a star field. Every star is a particle valued 0-f.
 * A constellation joins forty of those particles in address order.
 * Particles and lines are built only for the cells on screen.
 * Zoom frames one constellation at the closest and seven at the farthest.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.DaiConstellation = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  var HEX = '0123456789abcdef';
  var PALETTE = [
    '#d28a8a', '#f0eec4', '#eee6c7', '#a8d9da', '#67757d',
    '#9eb2c9', '#8fc5c1', '#e6ffed', '#967098', '#ffd7d7',
  ];
  var GAP = 1000;
  var FIT_MIN = 1;
  var FIT_MAX = 7;
  var GOLDEN = 2.399963229728653;

  function nibbles(address) {
    var m = /^dai([0-9a-f]{40})$/i.exec(String(address || '').trim());
    if (!m) return null;
    var out = new Array(40);
    var body = m[1].toLowerCase();
    for (var i = 0; i < 40; i++) out[i] = HEX.indexOf(body.charAt(i));
    return out;
  }

  function edgeColor(address) {
    var s = String(address || '');
    var n = 0;
    for (var i = 0; i < s.length; i++) n = (n * 33 + s.charCodeAt(i)) >>> 0;
    return PALETTE[n % PALETTE.length];
  }

  function shortAddress(address) {
    var m = /^dai([0-9a-f]{40})$/i.exec(String(address || '').trim());
    if (!m) return String(address || '');
    var body = m[1].toLowerCase();
    return 'dai' + body.slice(0, 3) + '...' + body.slice(-4);
  }

  function hash32(text) {
    var h = 2166136261;
    var s = String(text || '');
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) | 0;
      var t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function clampFit(n) {
    if (!isFinite(n)) return FIT_MAX;
    return Math.max(FIT_MIN, Math.min(FIT_MAX, n));
  }

  /* Local cloud. The first forty particles, in order, are the address.
     The rest are the random field those lines are drawn through. */
  function localFigure(address) {
    var slots = nibbles(address);
    if (!slots) return null;
    var rand = mulberry32(hash32(String(address).toLowerCase()));
    var path = [];
    var x = (rand() - 0.5) * GAP * 0.05;
    var y = (rand() - 0.5) * GAP * 0.05;
    var heading = rand() * Math.PI * 2;
    var maxR = GAP * 0.34;
    for (var i = 0; i < 40; i++) {
      heading += (rand() - 0.5) * 1.05;
      var step = GAP * (0.045 + rand() * 0.028);
      x += Math.cos(heading) * step;
      y += Math.sin(heading) * step;
      var dist = Math.hypot(x, y);
      if (dist > maxR) {
        x = x / dist * maxR;
        y = y / dist * maxR;
        heading = Math.atan2(-y, -x) + (rand() - 0.5);
      }
      path.push({ index: i, value: slots[i], x: x, y: y });
    }
    var fillers = [];
    for (var k = 0; k < 64; k++) {
      var ang = rand() * Math.PI * 2;
      var rad = Math.pow(rand(), 0.72) * GAP * 0.4;
      fillers.push({
        value: (rand() * 16) | 0,
        x: Math.cos(ang) * rad,
        y: Math.sin(ang) * rad,
      });
    }
    return { path: path, fillers: fillers };
  }

  function points(address) {
    var fig = localFigure(address);
    if (!fig) return null;
    return fig.path.map(function (p) {
      return { index: p.index, value: p.value, x: p.x, y: p.y };
    });
  }

  function particles(address) {
    var fig = localFigure(address);
    if (!fig) return null;
    return fig.path.concat(fig.fillers).map(function (p) {
      return { value: p.value, x: p.x, y: p.y };
    });
  }

  var canvas = null;
  var rows = [];
  var byAddr = new Map();
  var grid = new Map();
  var built = new Map();
  var stars = new Map();
  var fit = FIT_MAX;
  var camX = 0;
  var camY = 0;
  var z = 0;
  var aliases = Object.create(null);
  var listener = null;
  var bound = false;
  var drag = null;
  var pointers = new Map();
  var pinch = null;
  var viewW = 800;
  var viewH = 600;

  function notify() {
    if (typeof listener !== 'function') return;
    var count = rows.length;
    var index = count ? Math.max(0, Math.min(count - 1, z)) : -1;
    listener({ index: index, count: count, row: count ? rows[index] : null });
  }

  function selected() {
    if (!rows.length) return null;
    if (z < 0) z = 0;
    if (z >= rows.length) z = rows.length - 1;
    return rows[z];
  }

  function labelText(address) {
    var key = String(address || '').trim().toLowerCase();
    if (aliases[key]) return '\u2713 ' + aliases[key];
    return shortAddress(address);
  }

  function rememberAlias(address, alias) {
    var key = String(address || '').trim().toLowerCase();
    if (!key) return;
    aliases[key] = alias ? String(alias) : '';
  }

  function pullAlias(address) {
    var key = String(address || '').trim().toLowerCase();
    if (!key || Object.prototype.hasOwnProperty.call(aliases, key)) return;
    aliases[key] = '';
    if (typeof fetch !== 'function') return;
    fetch('/api/space/verified?space=' + encodeURIComponent(address), { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        var alias = data && data.record && data.record.verified && data.record.alias;
        if (!alias) return;
        aliases[key] = String(alias);
        draw();
      })
      .catch(function () {});
  }

  function paintLabel() {
    if (typeof document === 'undefined') return;
    var el = document.getElementById('exp-sky-addr');
    if (!el) return;
    var row = selected();
    var address = row && row.address ? row.address : '';
    if (address) pullAlias(address);
    el.textContent = address ? labelText(address) : '';
  }

  function bucketKey(x, y) {
    return Math.round(x / GAP) + ',' + Math.round(y / GAP);
  }

  function layout(next) {
    var list = [];
    for (var i = 0; i < next.length; i++) {
      var address = next[i] && next[i].address;
      if (!nibbles(address)) continue;
      list.push(next[i]);
    }
    list.sort(function (a, b) {
      var aa = String(a.address).toLowerCase();
      var bb = String(b.address).toLowerCase();
      if (aa < bb) return -1;
      if (aa > bb) return 1;
      return 0;
    });
    var placed = new Map();
    var buckets = new Map();
    for (var n = 0; n < list.length; n++) {
      var theta = n * GOLDEN;
      var radius = Math.sqrt(n / Math.PI) * GAP;
      var rand = mulberry32(hash32(String(list[n].address).toLowerCase()) ^ 0x51ed27);
      var x = Math.cos(theta) * radius + (rand() - 0.5) * GAP * 0.12;
      var y = Math.sin(theta) * radius + (rand() - 0.5) * GAP * 0.12;
      var item = { x: x, y: y, row: list[n], address: String(list[n].address) };
      placed.set(item.address.toLowerCase(), item);
      var key = bucketKey(x, y);
      var bucket = buckets.get(key);
      if (!bucket) buckets.set(key, bucket = []);
      bucket.push(item);
    }
    byAddr = placed;
    grid = buckets;
    built = new Map();
  }

  function focusSelected() {
    var row = selected();
    if (!row) return;
    var item = byAddr.get(String(row.address).toLowerCase());
    if (!item) return;
    camX = item.x;
    camY = item.y;
  }

  function viewWorld(pxW, pxH) {
    var n = clampFit(fit);
    var aspect = pxW / Math.max(1, pxH);
    var span = n <= 1 ? 0.78 : Math.sqrt(n) * 0.84;
    var worldW = GAP * span * Math.sqrt(aspect);
    var worldH = GAP * span / Math.sqrt(aspect);
    var a = {
      worldW: worldW,
      worldH: worldH,
      scale: pxW / worldW,
      x0: camX - worldW / 2,
      y0: camY - worldH / 2,
      x1: camX + worldW / 2,
      y1: camY + worldH / 2,
    };
    return a
  }

  function query(rect) {
    var hits = [];
    var x0 = Math.floor(rect.x0 / GAP) - 1;
    var x1 = Math.floor(rect.x1 / GAP) + 1;
    var y0 = Math.floor(rect.y0 / GAP) - 1;
    var y1 = Math.floor(rect.y1 / GAP) + 1;
    var seen = new Set();
    for (var cx = x0; cx <= x1; cx++) {
      for (var cy = y0; cy <= y1; cy++) {
        var bucket = grid.get(cx + ',' + cy);
        if (!bucket) continue;
        for (var i = 0; i < bucket.length; i++) {
          var item = bucket[i];
          var key = item.address.toLowerCase();
          if (seen.has(key)) continue;
          if (item.x < rect.x0 || item.x > rect.x1 || item.y < rect.y0 || item.y > rect.y1) continue;
          seen.add(key);
          hits.push(item);
        }
      }
    }
    return hits;
  }

  function ensureBuilt(address) {
    var key = String(address || '').toLowerCase();
    var hit = built.get(key);
    if (hit) return hit;
    var fig = localFigure(address);
    if (!fig) return null;
    built.set(key, fig);
    return fig;
  }

  function starCell(cx, cy) {
    var key = cx + ',' + cy;
    var hit = stars.get(key);
    if (hit) return hit;
    var rand = mulberry32((Math.imul(cx, 374761393) ^ Math.imul(cy, 668265263) ^ 0xa5a5a5) >>> 0);
    var count = 16 + ((rand() * 18) | 0);
    var cell = GAP * 0.5;
    var list = [];
    for (var i = 0; i < count; i++) {
      list.push({
        x: cx * cell + rand() * cell,
        y: cy * cell + rand() * cell,
        value: (rand() * 16) | 0,
        r: rand() < 0.08 ? 2.4 : 0.7 + rand() * 1.1,
        a: 0.22 + rand() * 0.7,
      });
    }
    stars.set(key, list);
    if (stars.size > 80) {
      var drop = stars.keys().next().value;
      stars.delete(drop);
    }
    return list;
  }

  function visibleStars(rect) {
    var cell = GAP * 0.5;
    var x0 = Math.floor(rect.x0 / cell) - 1;
    var x1 = Math.floor(rect.x1 / cell) + 1;
    var y0 = Math.floor(rect.y0 / cell) - 1;
    var y1 = Math.floor(rect.y1 / cell) + 1;
    var out = [];
    for (var cx = x0; cx <= x1; cx++) {
      for (var cy = y0; cy <= y1; cy++) out.push(starCell(cx, cy));
    }
    return out;
  }

  function warm(pxW, pxH) {
    viewW = pxW || viewW || 800;
    viewH = pxH || viewH || 600;
    var rect = viewWorld(viewW, viewH);
    var hits = query(rect);
    var keep = new Set();
    for (var i = 0; i < hits.length; i++) {
      var key = hits[i].address.toLowerCase();
      keep.add(key);
      ensureBuilt(hits[i].address);
    }
    built.forEach(function (_fig, key) {
      if (!keep.has(key)) built.delete(key);
    });
    visibleStars(rect);
    return { constellations: hits.length, built: built.size, stars: stars.size };
  }

  function softwareCanvas() {
    return typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent || '');
  }

  /* World point (camX, camY) lands on the canvas center, in device pixels. */
  function cameraTransform(cssW, cssH, dpr) {
    var view = viewWorld(cssW, cssH);
    var ratio = dpr > 0 ? dpr : 1;
    var scale = view.scale * ratio;
    return {
      scale: scale,
      e: (cssW * ratio) / 2 - camX * scale,
      f: (cssH * ratio) / 2 - camY * scale,
      w: cssW * ratio,
      h: cssH * ratio,
    };
  }

  function screenOf(worldX, worldY, cssW, cssH, dpr) {
    var frame = cameraTransform(cssW || viewW, cssH || viewH, dpr || 1);
    return {
      x: frame.scale * worldX + frame.e,
      y: frame.scale * worldY + frame.f,
      cx: frame.w / 2,
      cy: frame.h / 2,
    };
  }

  function draw() {
    if (!canvas || typeof canvas.getContext !== 'function') return;
    var rectBox = canvas.getBoundingClientRect();
    var cssW = Math.max(2, rectBox.width || viewW);
    var cssH = Math.max(2, rectBox.height || viewH);
    viewW = cssW;
    viewH = cssH;
    var dprCap = softwareCanvas() ? 1 : 2;
    var dpr = Math.min(dprCap, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    
    var w = Math.max(2, Math.floor(cssW * dpr));
    var h = Math.max(2, Math.floor(cssH * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    var ctx = canvas.getContext('2d');
    var view = viewWorld(cssW, cssH);
    var frame = cameraTransform(cssW, cssH, dpr);
    var scale = frame.scale;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    /* e and f are device pixels. cssW/2 * scale would park the camera in the top-left. */
    ctx.setTransform(scale, 0, 0, scale, frame.e, frame.f);

    var cells = visibleStars(view);
    for (var c = 0; c < cells.length; c++) {
      var list = cells[c];
      for (var s = 0; s < list.length; s++) {
        var star = list[s];
        if (star.x < view.x0 || star.x > view.x1 || star.y < view.y0 || star.y > view.y1) continue;
        ctx.globalAlpha = star.a;
        ctx.fillStyle = '#fff';
        ctx.beginPath();
        ctx.arc(star.x, star.y, Math.max(0.45, star.r) / scale, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    var hits = query(view);
    var keep = new Set();
    var selectedKey = '';
    var current = selected();
    if (current && current.address) selectedKey = String(current.address).toLowerCase();
    var close = fit <= 1.7;
    for (var pass = 0; pass < 2; pass++) {
      for (var i = 0; i < hits.length; i++) {
        var item = hits[i];
        var key = item.address.toLowerCase();
        var isSel = key === selectedKey;
        if ((pass === 0 && isSel) || (pass === 1 && !isSel)) continue;
        keep.add(key);
        var fig = ensureBuilt(item.address);
        if (!fig) continue;
        var live = Number(item.row && item.row.balance) > 0;
        ctx.globalAlpha = isSel ? 1 : 0.72;
        ctx.strokeStyle = isSel ? '#fff' : 'rgba(255,255,255,0.82)';
        ctx.fillStyle = '#fff';
        ctx.lineWidth = (isSel ? 1.55 : 1.05) / scale;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();
        for (var p = 0; p < fig.path.length; p++) {
          var at = fig.path[p];
          var px = item.x + at.x;
          var py = item.y + at.y;
          if (p === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.stroke();
        var dot = (isSel ? 3.1 : 2.1) / scale;
        for (var n = 0; n < fig.path.length; n++) {
          var node = fig.path[n];
          ctx.beginPath();
          ctx.arc(item.x + node.x, item.y + node.y, dot, 0, Math.PI * 2);
          ctx.fill();
        }
        if (close || isSel) {
          ctx.globalAlpha = isSel ? 0.55 : 0.28;
          for (var f = 0; f < fig.fillers.length; f++) {
            var extra = fig.fillers[f];
            ctx.beginPath();
            ctx.arc(item.x + extra.x, item.y + extra.y, (isSel ? 1.5 : 1.1) / scale, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        if (close) {
          ctx.globalAlpha = 0.9;
          ctx.font = (11 / scale) + 'px ui-monospace, monospace';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          for (var g = 0; g < fig.path.length; g++) {
            var lab = fig.path[g];
            ctx.fillText(HEX.charAt(lab.value), item.x + lab.x + 5 / scale, item.y + lab.y);
          }
        }
        if (isSel && !live) ctx.globalAlpha = 0.85;
      }
    }
    built.forEach(function (_fig, key) {
      if (!keep.has(key)) built.delete(key);
    });
    ctx.globalAlpha = 1;
    paintLabel();
  }

  function pick(clientX, clientY) {
    if (!canvas) return;
    var box = canvas.getBoundingClientRect();
    var view = viewWorld(box.width || viewW, box.height || viewH);
    var worldX = camX + (clientX - box.left - (box.width || viewW) / 2) / view.scale;
    var worldY = camY + (clientY - box.top - (box.height || viewH) / 2) / view.scale;
    var hits = query({
      x0: worldX - GAP,
      y0: worldY - GAP,
      x1: worldX + GAP,
      y1: worldY + GAP,
    });
    var best = null;
    var bestD = GAP * 0.42;
    for (var i = 0; i < hits.length; i++) {
      var d = Math.hypot(hits[i].x - worldX, hits[i].y - worldY);
      if (d < bestD) {
        bestD = d;
        best = hits[i];
      }
    }
    if (best) select(best.address);
  }

  function onDown(e) {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      drag = { x: e.clientX, y: e.clientY, camX: camX, camY: camY, moved: false };
      pinch = null;
    } else if (pointers.size === 2) {
      var pts = Array.from(pointers.values());
      pinch = { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), fit: fit };
      drag = null;
    }
  }

  function onMove(e) {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size >= 2 && pinch) {
      var pts = Array.from(pointers.values());
      var dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (pinch.dist > 8) {
        fit = clampFit(pinch.fit / (dist / pinch.dist));
        draw();
      }
      return;
    }
    if (!drag) return;
    var dx = e.clientX - drag.x;
    var dy = e.clientY - drag.y;
    if (dx * dx + dy * dy > 9) drag.moved = true;
    var view = viewWorld(viewW, viewH);
    camX = drag.camX - dx / view.scale;
    camY = drag.camY - dy / view.scale;
    draw();
  }

  function onUp(e) {
    var moved = drag && drag.moved;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (pointers.size === 0) {
      if (drag && !moved) pick(e.clientX, e.clientY);
      drag = null;
    }
  }

  function onWheel(e) {
    if (e.cancelable) e.preventDefault();
    var factor = e.deltaY > 0 ? 1.12 : 1 / 1.12;
    fit = clampFit(fit * factor);
    draw();
  }

  function bindInput() {
    if (!canvas || bound || typeof canvas.addEventListener !== 'function') return;
    bound = true;
    canvas.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('resize', draw);
  }

  function unbindInput() {
    if (!canvas || !bound || typeof canvas.removeEventListener !== 'function') {
      bound = false;
      return;
    }
    bound = false;
    canvas.removeEventListener('pointerdown', onDown);
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    canvas.removeEventListener('wheel', onWheel);
    window.removeEventListener('resize', draw);
    drag = null;
    pinch = null;
    pointers = new Map();
  }

  function load() {
    if (typeof fetch !== 'function') return;
    fetch('/api/explorer/accounts', { headers: { Accept: 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) {
        var next = (data && data.accounts) || [];
        if (next.length) {
          rows = next;
          if (z >= rows.length) z = 0;
          layout(rows);
          focusSelected();
        }
        draw();
        notify();
      })
      .catch(function () { draw(); notify(); });
  }

  function applyRows(next) {
    rows = next || [];
    if (z >= rows.length) z = 0;
    layout(rows);
    focusSelected();
    draw();
    notify();
  }

  function step(delta) {
    if (!rows.length) { notify(); return null; }
    var next = z + (Number(delta) < 0 ? -1 : 1);
    if (next < 0) next = 0;
    if (next >= rows.length) next = rows.length - 1;
    z = next;
    focusSelected();
    paintLabel();
    draw();
    notify();
    return selected();
  }

  function select(address) {
    var want = String(address || '').trim().toLowerCase();
    if (!/^dai[0-9a-f]{40}$/.test(want)) return false;
    var i = -1;
    for (var n = 0; n < rows.length; n++) {
      if (String(rows[n].address || '').toLowerCase() === want) { i = n; break; }
    }
    if (i < 0) {
      rows = [{ address: want, balance: 0 }].concat(rows);
      i = 0;
      layout(rows);
    }
    z = i;
    focusSelected();
    draw();
    notify();
    return true;
  }

  return {
    nibbles: nibbles,
    points: points,
    particles: particles,
    edgeColor: edgeColor,
    palette: PALETTE,
    shortAddress: shortAddress,
    labelText: labelText,
    rememberAlias: rememberAlias,
    mount: function (el) { canvas = el; },
    setRows: applyRows,
    setListener: function (fn) { listener = typeof fn === 'function' ? fn : null; notify(); },
    step: step,
    selected: function () { return selected(); },
    select: select,
    visit: function () {
      var row = selected();
      if (!row || !row.address) return '';
      if (typeof location !== 'undefined') location.hash = 'join/' + row.address;
      return row.address;
    },
    camera: function () { return { x: camX, y: camY }; },
    screenOf: screenOf,
    zoomBy: function (factor) {
      var f = Number(factor);
      if (!(f > 0)) return clampFit(fit);
      fit = clampFit(fit / f);
      draw();
      return fit;
    },
    frame: function () { return { min: FIT_MIN, max: FIT_MAX, count: clampFit(fit) }; },
    warm: warm,
    start: function () {
      if (!canvas) return;
      this.stop();
      bindInput();
      load();
      draw();
      notify();
    },
    stop: function () {
      unbindInput();
    },
    redraw: draw,
  };
});
