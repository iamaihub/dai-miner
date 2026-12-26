/* A DAI address is the prefix "dai" plus 40 hex symbols.
 * X is the slot (0 through 39). Y is the symbol chosen there (0-9, a-f).
 * Previous and next move from one wallet to the next. One wallet is one
 * connected path, and every segment of that path is one color.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.DaiConstellation = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  var HEX = '0123456789abcdef';
  var PALETTE = [
    '#b01212', '#f0eec4', '#f0d669', '#00f9ff', '#30617e',
    '#4a6b90', '#8fc5c1', '#e6ffed', '#967098', '#ffd7d7',
  ];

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

  /* x is the slot. y is the symbol at that slot. */
  function points(address) {
    var slots = nibbles(address);
    if (!slots) return null;
    var pts = [];
    for (var i = 0; i < 40; i++) {
      pts.push({ slot: i, value: slots[i], x: i, y: slots[i] });
    }
    return pts;
  }

  var canvas = null;
  var rows = [];
  var zoom = 1;
  var z = 0;
  var displayZ = 0;
  var raf = 0;
  var aliases = Object.create(null);
  var listener = null;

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

  /* depth 0 is the foreground. Larger depth sits behind it, smaller and skewed. */
  function place(p, w, h, depth) {
    var d = Math.max(0, depth || 0);
    var padX = Math.max(28, w * 0.06);
    var padY = Math.max(36, h * 0.1);
    var x = padX + (p.x / 39) * (w - padX * 2);
    var y = h - padY - (p.y / 15) * (h - padY * 2);
    var cx = w / 2 + d * w * 0.02;
    var cy = h / 2 - d * h * 0.055;
    var scale = zoom * (1 - d * 0.14);
    var deform = Math.sin((p.x + 1) * 0.55) * d * w * 0.018;
    return {
      x: cx + (x - w / 2) * scale + deform,
      y: cy + (y - h / 2) * scale * (1 - d * 0.08),
    };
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

  function drawGrid(ctx, w, h) {
    var padX = Math.max(28, w * 0.06);
    var padY = Math.max(36, h * 0.1);
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.lineWidth = 1;
    ctx.font = Math.max(11, Math.round(h * 0.028)) + 'px ui-monospace, monospace';
    for (var y = 0; y <= 15; y++) {
      var py = h - padY - (y / 15) * (h - padY * 2);
      ctx.beginPath();
      ctx.moveTo(padX, py);
      ctx.lineTo(w - padX, py);
      ctx.stroke();
      ctx.fillText(HEX.charAt(y), 8, py + 4);
    }
    ctx.restore();
  }

  /* Electron starts with the GPU off (Linux VMs fail GPU process init), so
     every blurred frame is software-painted. The browser keeps the blur. */
  function softwareCanvas() {
    return typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent || '');
  }

  var gridCanvas = null;
  var gridKey = '';

  function drawGridLayer(ctx, w, h) {
    if (typeof document === 'undefined' || !document.createElement) {
      drawGrid(ctx, w, h);
      return;
    }
    var key = w + 'x' + h;
    if (!gridCanvas || gridKey !== key) {
      gridCanvas = document.createElement('canvas');
      gridCanvas.width = w;
      gridCanvas.height = h;
      drawGrid(gridCanvas.getContext('2d'), w, h);
      gridKey = key;
    }
    ctx.drawImage(gridCanvas, 0, 0);
  }

  function drawPath(ctx, row, w, h, depth) {
    var pts = points(row.address);
    if (!pts) return;
    var d = Math.max(0, depth);
    var live = Number(row.balance) > 0;
    var color = edgeColor(row.address);
    ctx.save();
    if (!softwareCanvas()) ctx.filter = d > 0.08 ? ('blur(' + (d * 2.6).toFixed(2) + 'px)') : 'none';
    ctx.globalAlpha = Math.max(0.18, (1 - d * 0.22) * (live ? 1 : 0.55));
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = (live ? 2.4 : 1.5) * (1 - Math.min(d, 2) * 0.12);
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.beginPath();
    for (var i = 0; i < pts.length; i++) {
      var at = place(pts[i], w, h, d);
      if (i === 0) ctx.moveTo(at.x, at.y);
      else ctx.lineTo(at.x, at.y);
    }
    ctx.stroke();
    var dot = (live ? 3.2 : 2.2) * (1 - Math.min(d, 2) * 0.15);
    for (var n = 0; n < pts.length; n++) {
      var pt = place(pts[n], w, h, d);
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, dot, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  function draw() {
    if (!canvas) return;
    var rect = canvas.getBoundingClientRect();
    var dprCap = softwareCanvas() ? 1 : 2;
    var dpr = Math.min(dprCap, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    var w = Math.max(2, Math.floor(rect.width * dpr));
    var h = Math.max(2, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#0A0C0D';
    ctx.fillRect(0, 0, w, h);
    drawGridLayer(ctx, w, h);
    if (rows.length) {
      var base = Math.floor(displayZ);
      for (var layer = 3; layer >= 0; layer--) {
        var idx = base + layer;
        if (idx < 0 || idx >= rows.length) continue;
        var depth = idx - displayZ;
        if (depth < -0.35 || depth > 3.2) continue;
        drawPath(ctx, rows[idx], w, h, depth);
      }
    }
    paintLabel();
  }

  function settle() {
    if (raf) return;
    var step = function () {
      var delta = z - displayZ;
      if (Math.abs(delta) < 0.012) {
        displayZ = z;
        raf = 0;
        draw();
        return;
      }
      displayZ += delta * 0.18;
      draw();
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  }

  function load() {
    if (typeof fetch !== 'function') return;
    fetch('/api/explorer/accounts', { headers: { Accept: 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) {
        var next = (data && data.accounts) || [];
        if (next.length) rows = next;
        if (z >= rows.length) z = 0;
        displayZ = z;
        draw();
        notify();
      })
      .catch(function () { draw(); notify(); });
  }

  function step(delta) {
    if (!rows.length) { notify(); return null; }
    var next = z + (Number(delta) < 0 ? -1 : 1);
    if (next < 0) next = 0;
    if (next >= rows.length) next = rows.length - 1;
    z = next;
    paintLabel();
    if (softwareCanvas() || typeof requestAnimationFrame !== 'function') {
      displayZ = z;
      draw();
    } else settle();
    notify();
    return selected();
  }

  return {
    nibbles: nibbles,
    points: points,
    edgeColor: edgeColor,
    palette: PALETTE,
    shortAddress: shortAddress,
    labelText: labelText,
    rememberAlias: rememberAlias,
    mount: function (el) { canvas = el; },
    setRows: function (next) {
      rows = next || [];
      if (z >= rows.length) z = 0;
      displayZ = z;
      draw();
      notify();
    },
    setListener: function (fn) { listener = typeof fn === 'function' ? fn : null; notify(); },
    step: step,
    selected: function () { return selected(); },
    select: function (address) {
      var want = String(address || '').trim().toLowerCase();
      if (!/^dai[0-9a-f]{40}$/.test(want)) return false;
      var i = -1;
      for (var n = 0; n < rows.length; n++) {
        if (String(rows[n].address || '').toLowerCase() === want) { i = n; break; }
      }
      if (i < 0) {
        rows = [{ address: want, balance: 0 }].concat(rows);
        i = 0;
      }
      z = i;
      displayZ = z;
      draw();
      notify();
      return true;
    },
    visit: function () {
      var row = selected();
      if (!row || !row.address) return '';
      if (typeof location !== 'undefined') location.hash = 'join/' + row.address;
      return row.address;
    },
    zoomBy: function (factor) {
      zoom = Math.max(0.35, Math.min(8, zoom * factor));
      draw();
    },
    start: function () {
      if (!canvas) return;
      this.stop();
      load();
      draw();
      notify();
    },
    stop: function () {
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf);
      raf = 0;
    },
    redraw: draw,
  };
});
