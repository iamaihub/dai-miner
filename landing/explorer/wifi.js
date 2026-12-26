/* Community Wifi. Hotspots live in this browser only (localStorage).
 * The map is OpenStreetMap tiles. Range is a circle in meters around the point. */
(function () {
  var KEY = 'dai.wifi.hotspots';
  var view = { lat: 20, lng: 0, zoom: 2 };
  var rows = [];
  var picking = false;
  var located = false;
  var drag = null;
  var selectedId = null;

  function $(id) { return document.getElementById(id); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function load() {
    try {
      var raw = JSON.parse(localStorage.getItem(KEY) || '[]');
      rows = Array.isArray(raw) ? raw.filter(function (r) { return r && typeof r === 'object'; }) : [];
    } catch (e) { rows = []; }
  }

  function persist() {
    try { localStorage.setItem(KEY, JSON.stringify(rows)); } catch (e) { /* private mode */ }
  }

  function clampLat(lat) { return Math.max(-85, Math.min(85, lat)); }
  function wrapLng(lng) {
    var x = ((lng + 180) % 360 + 360) % 360 - 180;
    return x === -180 ? 180 : x;
  }

  function project(lat, lng, zoom) {
    var s = 256 * Math.pow(2, zoom);
    var x = (lng + 180) / 360 * s;
    var sin = Math.sin(clampLat(lat) * Math.PI / 180);
    var y = (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s;
    return { x: x, y: y };
  }

  function unproject(x, y, zoom) {
    var s = 256 * Math.pow(2, zoom);
    var lng = x / s * 360 - 180;
    var n = Math.PI - 2 * Math.PI * y / s;
    var lat = 180 / Math.PI * Math.atan(Math.sinh(n));
    return { lat: clampLat(lat), lng: wrapLng(lng) };
  }

  function origin(w, h) {
    var c = project(view.lat, view.lng, view.zoom);
    return { x: c.x - w / 2, y: c.y - h / 2 };
  }

  function spotPx(row, w, h) {
    var o = origin(w, h);
    var p = project(row.lat, row.lng, view.zoom);
    var mpp = 156543.03392 * Math.cos(clampLat(row.lat) * Math.PI / 180) / Math.pow(2, view.zoom);
    var range = Number(row.range) || 50;
    return { x: p.x - o.x, y: p.y - o.y, r: Math.max(0, range / mpp) };
  }

  function paint() {
    var map = $('exp-wifi-map');
    var tiles = $('exp-wifi-tiles');
    var canvas = $('exp-wifi-canvas');
    if (!map || !tiles || !canvas || map.hidden) return;
    var rect = map.getBoundingClientRect();
    var w = Math.max(1, rect.width);
    var h = Math.max(1, rect.height);
    var o = origin(w, h);
    var z = view.zoom;
    var n = Math.pow(2, z);
    var x0 = Math.floor(o.x / 256);
    var y0 = Math.floor(o.y / 256);
    var x1 = Math.floor((o.x + w) / 256);
    var y1 = Math.floor((o.y + h) / 256);
    var html = '';
    for (var x = x0; x <= x1; x++) {
      for (var y = y0; y <= y1; y++) {
        if (y < 0 || y >= n) continue;
        var wx = ((x % n) + n) % n;
        var left = Math.round(x * 256 - o.x);
        var top = Math.round(y * 256 - o.y);
        html += '<img alt="" draggable="false" src="https://tile.openstreetmap.org/' + z + '/' + wx + '/' + y + '.png" style="position:absolute;left:' + left + 'px;top:' + top + 'px;width:256px;height:256px">';
      }
    }
    tiles.innerHTML = html;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    rows.forEach(function (row) {
      var at = spotPx(row, w, h);
      ctx.beginPath();
      ctx.arc(at.x, at.y, Math.max(at.r, 1), 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(22,163,74,0.28)';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = 'rgba(21,128,61,0.9)';
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(at.x, at.y, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#166534';
      ctx.fill();
    });
  }

  function hitTest(localX, localY) {
    var map = $('exp-wifi-map');
    if (!map) return null;
    var rect = map.getBoundingClientRect();
    var best = null;
    rows.forEach(function (row) {
      var at = spotPx(row, rect.width, rect.height);
      var reach = Math.max(at.r, 16);
      var dist = Math.hypot(localX - at.x, localY - at.y);
      if (dist <= reach && (!best || dist < best.dist)) best = { row: row, dist: dist };
    });
    return best ? best.row : null;
  }

  function field(id) { return $(id); }

  function readForm() {
    return {
      name: (field('wifi-name').value || '').trim(),
      ssid: (field('wifi-ssid').value || '').trim(),
      password: field('wifi-password').value || '',
      security: field('wifi-security').value || 'WPA2',
      lat: Number(field('wifi-lat').value),
      lng: Number(field('wifi-lng').value),
      range: Number(field('wifi-range').value),
      notes: (field('wifi-notes').value || '').trim(),
      contact: (field('wifi-contact').value || '').trim(),
    };
  }

  function fillForm(row) {
    field('wifi-name').value = row.name || '';
    field('wifi-ssid').value = row.ssid || '';
    field('wifi-password').value = row.password || '';
    field('wifi-security').value = row.security || 'WPA2';
    field('wifi-lat').value = row.lat == null || row.lat === '' ? '' : String(row.lat);
    field('wifi-lng').value = row.lng == null || row.lng === '' ? '' : String(row.lng);
    field('wifi-range').value = row.range == null || row.range === '' ? '50' : String(row.range);
    field('wifi-notes').value = row.notes || '';
    field('wifi-contact').value = row.contact || '';
  }

  function formError(msg) {
    var el = $('wifi-error');
    if (!el) return;
    el.hidden = !msg;
    el.textContent = msg || '';
  }

  function showDetail(row) {
    selectedId = row ? row.id : null;
    var box = $('exp-wifi-detail');
    if (!box) return;
    if (!row) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    var pass = row.password ? esc(row.password) : '—';
    box.innerHTML = ''
      + '<h3>' + esc(row.name || 'Hotspot') + '</h3>'
      + '<dl>'
      + '<dt>SSID</dt><dd>' + esc(row.ssid || '') + '</dd>'
      + '<dt>Password</dt><dd>' + pass + '</dd>'
      + '<dt>Security</dt><dd>' + esc(row.security || '') + '</dd>'
      + '<dt>Range</dt><dd>' + esc(row.range) + ' m</dd>'
      + '<dt>Notes</dt><dd>' + esc(row.notes || '—') + '</dd>'
      + '<dt>Contact</dt><dd>' + esc(row.contact || '—') + '</dd>'
      + '<dt>Coordinates</dt><dd>' + esc(Number(row.lat).toFixed(5)) + ', ' + esc(Number(row.lng).toFixed(5)) + '</dd>'
      + '</dl>'
      + '<button type="button" class="exp-home-btn" id="wifi-remove">Remove</button>';
    var btn = $('wifi-remove');
    if (btn) btn.addEventListener('click', function () { remove(row.id); });
  }

  function renderList() {
    var list = $('exp-wifi-list');
    if (!list) return;
    if (!rows.length) {
      list.innerHTML = '<p class="muted">No hotspots yet. Use Add to put one on the map.</p>';
      return;
    }
    list.innerHTML = rows.map(function (row) {
      return '<button type="button" class="exp-wifi-row" data-id="' + esc(row.id) + '">'
        + '<strong>' + esc(row.name) + '</strong>'
        + '<span>' + esc(row.ssid) + ' · ' + esc(row.security || '') + ' · ' + esc(row.range) + ' m</span>'
        + '</button>';
    }).join('');
    Array.prototype.forEach.call(list.querySelectorAll('.exp-wifi-row'), function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.getAttribute('data-id');
        var row = rows.filter(function (r) { return r.id === id; })[0];
        if (row) showDetail(row);
      });
    });
  }

  function show(which) {
    var list = $('exp-wifi-list');
    var map = $('exp-wifi-map');
    var form = $('exp-wifi-form');
    var hint = $('exp-wifi-pickhint');
    if (list) list.hidden = which !== 'list';
    if (map) map.hidden = which !== 'map';
    if (form) form.hidden = which !== 'add';
    if (hint) hint.hidden = !(which === 'map' && picking);
    if (which !== 'list' && which !== 'map') showDetail(null);
    Array.prototype.forEach.call(document.querySelectorAll('#exp-wifi-foot [data-wifi]'), function (btn) {
      btn.classList.toggle('is-on', btn.getAttribute('data-wifi') === which);
    });
    if (which === 'list') renderList();
    if (which === 'map') requestAnimationFrame(paint);
  }

  function remove(id) {
    rows = rows.filter(function (r) { return r.id !== id; });
    persist();
    showDetail(null);
    renderList();
    paint();
  }

  function saveForm(ev) {
    if (ev) ev.preventDefault();
    var draft = readForm();
    if (!draft.name || !draft.ssid) { formError('Name and SSID are required.'); return; }
    if (!isFinite(draft.lat) || draft.lat < -90 || draft.lat > 90) { formError('Latitude must be between -90 and 90.'); return; }
    if (!isFinite(draft.lng) || draft.lng < -180 || draft.lng > 180) { formError('Longitude must be between -180 and 180.'); return; }
    if (!isFinite(draft.range)) draft.range = 50;
    draft.range = Math.max(5, Math.min(5000, draft.range));
    if (['open', 'WPA2', 'WPA3'].indexOf(draft.security) < 0) draft.security = 'WPA2';
    draft.id = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    draft.created = Date.now();
    rows.push(draft);
    persist();
    formError('');
    fillForm({ security: 'WPA2', range: 50 });
    view.lat = draft.lat;
    view.lng = draft.lng;
    if (view.zoom < 14) view.zoom = 15;
    selectedId = draft.id;
    show('map');
    showDetail(draft);
  }

  function locate() {
    if (located || !navigator.geolocation) return;
    located = true;
    navigator.geolocation.getCurrentPosition(function (pos) {
      if (drag) return;
      view.lat = pos.coords.latitude;
      view.lng = pos.coords.longitude;
      view.zoom = 15;
      paint();
    }, function () { /* stay on the world view */ }, { maximumAge: 600000, timeout: 8000 });
  }

  function bind() {
    var root = $('exp-wifi');
    if (!root || root.dataset.bound) return;
    root.dataset.bound = '1';
    var map = $('exp-wifi-map');
    Array.prototype.forEach.call(document.querySelectorAll('#exp-wifi-foot [data-wifi]'), function (btn) {
      btn.addEventListener('click', function () {
        picking = false;
        show(btn.getAttribute('data-wifi'));
      });
    });
    var form = $('exp-wifi-form');
    if (form) form.addEventListener('submit', saveForm);
    var pick = $('wifi-pick');
    if (pick) pick.addEventListener('click', function () {
      formError('');
      picking = true;
      show('map');
    });
    var zin = $('exp-wifi-zin');
    var zout = $('exp-wifi-zout');
    if (zin) zin.addEventListener('click', function () { view.zoom = Math.min(18, view.zoom + 1); paint(); });
    if (zout) zout.addEventListener('click', function () { view.zoom = Math.max(2, view.zoom - 1); paint(); });
    if (map) {
      map.addEventListener('wheel', function (e) {
        e.preventDefault();
        view.zoom = Math.max(2, Math.min(18, view.zoom + (e.deltaY < 0 ? 1 : -1)));
        paint();
      }, { passive: false });
      map.addEventListener('pointerdown', function (e) {
        if (e.target.closest && e.target.closest('button, a, .exp-wifi-detail')) return;
        map.setPointerCapture(e.pointerId);
        drag = { x: e.clientX, y: e.clientY, lat: view.lat, lng: view.lng, moved: false };
      });
      map.addEventListener('pointermove', function (e) {
        if (!drag) return;
        var dx = e.clientX - drag.x;
        var dy = e.clientY - drag.y;
        if (Math.hypot(dx, dy) > 5) drag.moved = true;
        var c = project(drag.lat, drag.lng, view.zoom);
        var next = unproject(c.x - dx, c.y - dy, view.zoom);
        view.lat = next.lat;
        view.lng = next.lng;
        paint();
      });
      map.addEventListener('pointerup', function (e) {
        if (!drag) return;
        var moved = drag.moved;
        drag = null;
        if (moved) return;
        var rect = map.getBoundingClientRect();
        var localX = e.clientX - rect.left;
        var localY = e.clientY - rect.top;
        if (picking) {
          var o = origin(rect.width, rect.height);
          var at = unproject(o.x + localX, o.y + localY, view.zoom);
          field('wifi-lat').value = at.lat.toFixed(6);
          field('wifi-lng').value = at.lng.toFixed(6);
          picking = false;
          show('add');
          return;
        }
        var row = hitTest(localX, localY);
        showDetail(row);
      });
      map.addEventListener('pointercancel', function () { drag = null; });
    }
    window.addEventListener('resize', function () {
      if ($('exp-wifi') && !$('exp-wifi').hidden && $('exp-wifi-map') && !$('exp-wifi-map').hidden) paint();
    });
  }

  window.DaiWifi = {
    open: function () {
      bind();
      load();
      if (!field('wifi-range').value) field('wifi-range').value = '50';
      var foot = document.querySelector('#exp-wifi-foot .is-on');
      show(foot ? foot.getAttribute('data-wifi') : 'map');
      locate();
      requestAnimationFrame(paint);
    },
  };
})();
