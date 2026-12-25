/* A DAI address is the prefix "dai" plus 40 hex symbols.
 * Each symbol has 16 choices. One address is a path through those 40 choices.
 */
(function (root, factory) {
  var api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.DaiConstellation = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  var HEX = '0123456789abcdef';
  var INK = ['#f4f1e8', '#ffe7a3', '#9fd0ff', '#8ef0b0', '#ffb1aa'];

  function nibbles(address) {
    var m = /^dai([0-9a-f]{40})$/i.exec(String(address || '').trim());
    if (!m) return null;
    var out = new Array(40);
    var body = m[1].toLowerCase();
    for (var i = 0; i < 40; i++) out[i] = HEX.indexOf(body.charAt(i));
    return out;
  }

  function edgeColor(address, balance, slot) {
    if (!(Number(balance) > 0)) return 'rgba(255,255,255,0.14)';
    var n = parseInt(String(address).slice(-2), 16) || 0;
    var tier = Number(balance) >= 1e12 ? 0 : (Number(balance) >= 1e9 ? 1 : 2);
    return INK[(n + slot + tier) % INK.length];
  }

  /* Unit layout: x across the 40 slots, y is the chosen symbol. */
  function points(address) {
    var slots = nibbles(address);
    if (!slots) return null;
    var pts = [];
    for (var i = 0; i < 40; i++) {
      var t = i / 39;
      var ang = (t - 0.5) * Math.PI * 1.2;
      var rad = 0.34 + (slots[i] / 15) * 0.28;
      pts.push({
        slot: i,
        value: slots[i],
        x: Math.cos(ang) * rad,
        y: Math.sin(ang) * rad * 0.72,
      });
    }
    return pts;
  }

  var canvas = null;
  var rows = [];
  var zoom = 1;
  var panX = 0;
  var panY = 0;
  var raf = 0;
  var drag = null;

  function place(p, w, h) {
    var s = Math.min(w, h) * 0.92 * zoom;
    return { x: w / 2 + panX + p.x * s, y: h / 2 + panY + p.y * s };
  }

  function draw() {
    if (!canvas) return;
    var rect = canvas.getBoundingClientRect();
    var dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    var w = Math.max(2, Math.floor(rect.width * dpr));
    var h = Math.max(2, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0A0C0D';
    ctx.fillRect(0, 0, w, h);
    var list = rows.length ? rows : [];
    list.forEach(function (row) {
      var pts = points(row.address);
      if (!pts) return;
      var live = Number(row.balance) > 0;
      for (var i = 0; i < pts.length - 1; i++) {
        var a = place(pts[i], w, h);
        var b = place(pts[i + 1], w, h);
        ctx.strokeStyle = edgeColor(row.address, row.balance, i);
        ctx.lineWidth = live ? Math.max(1.2, dpr) : 1;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.stroke();
      }
      pts.forEach(function (p) {
        var at = place(p, w, h);
        ctx.fillStyle = live ? '#f7f4ea' : 'rgba(255,255,255,0.35)';
        ctx.beginPath();
        ctx.arc(at.x, at.y, live ? 2.2 * dpr : 1.3 * dpr, 0, Math.PI * 2);
        ctx.fill();
      });
    });
  }

  function load() {
    if (typeof fetch !== 'function') return;
    fetch('/api/explorer/accounts', { headers: { Accept: 'application/json' } })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (data) {
        rows = (data && data.accounts) || [];
        draw();
      })
      .catch(function () { draw(); });
  }

  function onWheel(e) {
    e.preventDefault();
    var next = zoom * (e.deltaY > 0 ? 0.9 : 1.1);
    zoom = Math.max(0.35, Math.min(8, next));
    draw();
  }

  function onDown(e) {
    drag = { x: e.clientX, y: e.clientY, panX: panX, panY: panY };
  }

  function onMove(e) {
    if (!drag) return;
    panX = drag.panX + (e.clientX - drag.x);
    panY = drag.panY + (e.clientY - drag.y);
    draw();
  }

  function onUp() { drag = null; }

  return {
    nibbles: nibbles,
    points: points,
    edgeColor: edgeColor,
    mount: function (el) { canvas = el; },
    setRows: function (next) { rows = next || []; draw(); },
    zoomBy: function (factor) {
      zoom = Math.max(0.35, Math.min(8, zoom * factor));
      draw();
    },
    start: function () {
      if (!canvas) return;
      this.stop();
      load();
      canvas.addEventListener('wheel', onWheel, { passive: false });
      canvas.addEventListener('pointerdown', onDown);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      draw();
    },
    stop: function () {
      if (!canvas) return;
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    },
    redraw: draw,
  };
});
