/* First-person space. One heading drives movement and the camera.
 * yaw 0 looks along +x. Right is (sin yaw, -cos yaw), so at yaw 0 right is -z.
 * The camera plane is that same right vector. Look-left increases yaw.
 */
(function () {
  var MAP = [
    [1,1,1,1,1,1,1,1,1,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,0,0,0,0,0,0,0,0,1],
    [1,1,1,1,1,1,1,1,1,1],
  ];
  var SPEED = 2.4;
  var st = null;
  var canvas = null;
  var raf = 0;
  var keys = {};
  var last = 0;
  var dragX = null;
  var dragY = null;
  var listening = false;

  function fresh() {
    return {
      x: 2.5, z: 2.5, yaw: 0, pitch: 0, y: 0, vy: 0, floor: null,
      pose: 'stand',
      gate: { move: true, take: true, create: true, owner: true },
      hands: { left: null, right: null },
      publicInv: loadBag('dai.space.inv.public'),
      privateInv: loadBag('dai.space.inv.private'),
      sprites: [
        { kind: 'chest', name: 'chest', x: 3.8, z: 2.95 },
        { kind: 'token', name: 'token', x: 5.7, z: 1.57 },
      ],
    };
  }

  function loadBag(key) {
    try {
      var raw = JSON.parse(localStorage.getItem(key) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (e) { return []; }
  }

  function saveBags() {
    try {
      localStorage.setItem('dai.space.inv.public', JSON.stringify(st.publicInv));
      localStorage.setItem('dai.space.inv.private', JSON.stringify(st.privateInv));
    } catch (e) { /* private mode can block storage */ }
  }

  function blocked(x, z) {
    var cx = Math.floor(x), cz = Math.floor(z);
    if (cz < 0 || cx < 0 || cz >= MAP.length || cx >= MAP[0].length) return true;
    return MAP[cz][cx] === 1;
  }

  function tryMove(nx, nz) {
    if (!blocked(nx, st.z)) st.x = nx;
    if (!blocked(st.x, nz)) st.z = nz;
  }

  function basis() {
    var fX = Math.cos(st.yaw), fZ = Math.sin(st.yaw);
    return { fX: fX, fZ: fZ, rX: fZ, rZ: -fX };
  }

  function step(dt) {
    if (st.gate.move && st.pose === 'stand') {
      var b = basis();
      var mx = 0, mz = 0;
      if (keys.ArrowUp || keys.KeyW) { mx += b.fX; mz += b.fZ; }
      if (keys.ArrowDown || keys.KeyS) { mx -= b.fX; mz -= b.fZ; }
      if (keys.ArrowRight || keys.KeyD) { mx += b.rX; mz += b.rZ; }
      if (keys.ArrowLeft || keys.KeyA) { mx -= b.rX; mz -= b.rZ; }
      var len = Math.hypot(mx, mz);
      if (len > 0) tryMove(st.x + mx / len * SPEED * dt, st.z + mz / len * SPEED * dt);
    }
    if (keys.KeyQ) st.yaw += dt * 1.6;
    if (keys.KeyE) st.yaw -= dt * 1.6;
    if (keys.PitchUp) st.pitch = Math.min(0.7, st.pitch + dt * 0.8);
    if (keys.PitchDown) st.pitch = Math.max(-0.7, st.pitch - dt * 0.8);
    st.vy -= 9 * dt;
    st.y += st.vy * dt;
    if (st.y < 0) { st.y = 0; st.vy = 0; }
  }

  function cameraPlane() {
    var b = basis();
    return { b: b, planeX: b.rX * 0.66, planeZ: b.rZ * 0.66 };
  }

  function project(px, pz, cam) {
    var b = cam.b;
    var dx = px - st.x, dz = pz - st.z;
    var inv = 1 / (cam.planeX * b.fZ - b.fX * cam.planeZ);
    return {
      tx: inv * (b.fZ * dx - b.fX * dz),
      tz: inv * (-cam.planeZ * dx + cam.planeX * dz),
    };
  }

  /* Positive pitch looks up: the horizon moves down the canvas, so more sky shows. */
  function horizonAt(h, pitch, y) {
    return h * (0.42 + pitch * 0.45) - y * 80;
  }

  function cast(ctx, w, h) {
    var horizon = horizonAt(h, st.pitch, st.y);
    if (st.pose === 'sit') horizon += h * 0.1;
    if (st.pose === 'lay') horizon += h * 0.22;
    ctx.fillStyle = '#d7ebe3';
    ctx.fillRect(0, 0, w, horizon);
    if (st.floor) {
      ctx.drawImage(st.floor, 0, horizon, w, h - horizon);
    } else {
      ctx.fillStyle = '#7f9488';
      ctx.fillRect(0, horizon, w, h - horizon);
    }
    var cam = cameraPlane();
    var b = cam.b;
    var planeX = cam.planeX, planeZ = cam.planeZ;
    var depth = new Float32Array(w);
    var col;
    for (col = 0; col < w; col++) {
      var cameraX = 2 * col / w - 1;
      var rayX = b.fX + planeX * cameraX;
      var rayZ = b.fZ + planeZ * cameraX;
      var mapX = Math.floor(st.x), mapZ = Math.floor(st.z);
      var deltaX = rayX === 0 ? 1e9 : Math.abs(1 / rayX);
      var deltaZ = rayZ === 0 ? 1e9 : Math.abs(1 / rayZ);
      var stepX = rayX < 0 ? -1 : 1;
      var stepZ = rayZ < 0 ? -1 : 1;
      var sideX = rayX < 0 ? (st.x - mapX) * deltaX : (mapX + 1 - st.x) * deltaX;
      var sideZ = rayZ < 0 ? (st.z - mapZ) * deltaZ : (mapZ + 1 - st.z) * deltaZ;
      var side = 0, hit = 0, guard = 0;
      while (!hit && guard++ < 32) {
        if (sideX < sideZ) { sideX += deltaX; mapX += stepX; side = 0; }
        else { sideZ += deltaZ; mapZ += stepZ; side = 1; }
        if (mapZ < 0 || mapX < 0 || mapZ >= MAP.length || mapX >= MAP[0].length || MAP[mapZ][mapX] === 1) hit = 1;
      }
      var perp = side === 0 ? (sideX - deltaX) : (sideZ - deltaZ);
      if (perp < 0.05) perp = 0.05;
      depth[col] = perp;
      var line = Math.min(h, Math.floor(h / perp));
      var top = Math.floor(horizon - line / 2);
      ctx.fillStyle = side === 0 ? '#3c9a5c' : '#2b7344';
      ctx.fillRect(col, top, 1, line);
    }
    var sprites = st.sprites.map(function (s) {
      var p = project(s.x, s.z, cam);
      return { s: s, tx: p.tx, tz: p.tz };
    }).filter(function (s) { return s.tz > 0.15; });
    sprites.sort(function (a, c) { return c.tz - a.tz; });
    sprites.forEach(function (s) {
      var sh = Math.abs(h / s.tz) * 0.62;
      var sw = sh * 0.55;
      var sx = Math.floor((w / 2) * (1 + s.tx / s.tz) - sw / 2);
      var sy = Math.floor(horizon - sh / 2);
      var colors = { human: '#e7d3b0', chest: '#8a5a2b', token: '#86efac', block: '#16a34a', player: '#dbe7ff', model: '#c4b5fd' };
      var x0 = Math.max(0, sx), x1 = Math.min(w, sx + sw);
      for (var x = x0; x < x1; x++) {
        if (s.tz < depth[x]) {
          ctx.fillStyle = colors[s.s.kind] || '#16a34a';
          ctx.fillRect(x, sy, 1, sh);
        }
      }
    });
    ctx.fillStyle = 'rgba(12,18,16,0.55)';
    ctx.fillRect(w / 2 - 8, h / 2 - 2, 16, 4);
    ctx.fillRect(w / 2 - 2, h / 2 - 8, 4, 16);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(w / 2 - 6, h / 2 - 1, 12, 2);
    ctx.fillRect(w / 2 - 1, h / 2 - 6, 2, 12);
  }

  function frame(now) {
    if (!st || !canvas) return;
    var dt = Math.min(0.05, (now - last) / 1000 || 0);
    last = now;
    step(dt);
    var rect = canvas.getBoundingClientRect();
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    var w = Math.max(2, Math.floor(rect.width * dpr));
    var h = Math.max(2, Math.floor(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    cast(canvas.getContext('2d'), w, h);
    raf = requestAnimationFrame(frame);
  }

  function held() {
    return st.hands.right || st.hands.left;
  }

  function clearHeld() {
    if (st.hands.right) st.hands.right = null;
    else st.hands.left = null;
  }

  function nearest(kinds, reach) {
    var best = null, bestD = reach;
    st.sprites.forEach(function (s) {
      if (kinds.indexOf(s.kind) === -1) return;
      var d = Math.hypot(s.x - st.x, s.z - st.z);
      if (d < bestD) { best = s; bestD = d; }
    });
    return best;
  }

  function typingTarget(el) {
    if (!el || !el.tagName) return false;
    var tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return !!el.isContentEditable;
  }

  function spaceHidden() {
    var frame = document.getElementById('exp-space');
    return !frame || frame.hidden;
  }

  function onKey(e, down) {
    if (!st) return;
    // A focused field, or a hidden world, is not a game controller.
    if (typingTarget(e.target) || spaceHidden()) {
      if (!down) keys[e.code] = false;
      return;
    }
    keys[e.code] = down;
    if (!down) return;
    if (e.code === 'Space') { e.preventDefault(); api.jump(); }
  }

  function onDrag(e) {
    if (!st || !st.gate.move || dragX == null) return;
    st.yaw -= (e.clientX - dragX) * 0.005;
    st.pitch -= (e.clientY - dragY) * 0.004;
    if (st.pitch > 0.7) st.pitch = 0.7;
    if (st.pitch < -0.7) st.pitch = -0.7;
    dragX = e.clientX;
    dragY = e.clientY;
  }

  var api = {
    mount: function (el) { canvas = el; },
    start: function () {
      if (!canvas) return;
      if (!st) st = fresh();
      if (!listening) {
        listening = true;
        window.addEventListener('keydown', function (e) { onKey(e, true); });
        window.addEventListener('keyup', function (e) { onKey(e, false); });
        window.addEventListener('focusin', function () {
          if (typingTarget(document.activeElement)) keys = {};
        });
        canvas.addEventListener('pointerdown', function (e) { dragX = e.clientX; dragY = e.clientY; });
        window.addEventListener('pointerup', function () { dragX = null; dragY = null; });
        window.addEventListener('pointermove', onDrag);
      }
      last = performance.now();
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(frame);
    },
    stop: function () {
      cancelAnimationFrame(raf);
      keys = {};
    },
    setGate: function (gate) { if (st) st.gate = gate; },
    hold: function (code, on) { keys[code] = !!on; },
    jump: function () {
      if (!st || !st.gate.move || st.pose !== 'stand' || st.y > 0.05) return 'Stay standing to jump.';
      st.vy = 4.2;
      return 'Jump.';
    },
    pose: function (next) {
      if (!st || !st.gate.move) return 'You cannot move here.';
      st.pose = st.pose === next ? 'stand' : next;
      return st.pose === 'stand' ? 'Standing.' : (st.pose === 'sit' ? 'Sitting.' : 'Lying down.');
    },
    take: function () {
      if (!st || !st.gate.take) return 'You cannot take things here.';
      var item = nearest(['token', 'block', 'human'], 1.5);
      if (!item) return 'Nothing in reach.';
      if (st.hands.right && st.hands.left) return 'Both hands are full.';
      if (!st.hands.right) st.hands.right = item.name;
      else st.hands.left = item.name;
      st.sprites = st.sprites.filter(function (s) { return s !== item; });
      return 'Took the ' + item.name + '.';
    },
    hand: function (side) {
      if (!st) return '';
      var item = st.hands[side];
      return item ? (side + ' hand uses the ' + item + '.') : (side + ' hand is empty.');
    },
    stash: function (which) {
      if (!st) return '';
      var item = held();
      if (!item) return 'Your hands are empty.';
      if (which === 'private') {
        if (!st.gate.owner) return 'The private chest belongs to the owner of this space.';
        if (!api.nearChest()) return 'The private chest is at the spawn of this space.';
        st.privateInv.push(item);
      } else {
        st.publicInv.push(item);
      }
      clearHeld();
      saveBags();
      return which === 'private' ? 'Put it in the private chest.' : 'Put it in the public pack.';
    },
    nearChest: function () {
      var chest = nearest(['chest'], 1.6);
      return !!chest;
    },
    createFromSpeech: function (text) {
      if (!st || !st.gate.create) return 'Visitors cannot create here. You can look and use what is already here.';
      var human = /\b(human|person|figure|visitor)\b/i.test(text);
      var b = basis();
      st.sprites.push({
        kind: human ? 'human' : 'block',
        name: human ? 'human' : 'block',
        x: st.x + b.fX * 1.7,
        z: st.z + b.fZ * 1.7,
      });
      return human ? 'A human is standing in front of you.' : 'Placed in front of you.';
    },
    place: function () {
      if (!st) return null;
      return { x: st.x, z: st.z, yaw: st.yaw, pitch: st.pitch };
    },
    setOthers: function (list) {
      if (!st) return;
      st.sprites = st.sprites.filter(function (s) { return s.kind !== 'player'; });
      (list || []).forEach(function (p) {
        st.sprites.push({ kind: 'player', name: p.name || 'player', x: Number(p.x) || 0, z: Number(p.z) || 0 });
      });
    },
    setFloor: function (image) { if (st) st.floor = image || null; },
    placeModel: function (name) {
      if (!st) return 'The space is not open.';
      var b = basis();
      st.sprites.push({ kind: 'model', name: name || 'model', x: st.x + b.fX * 1.7, z: st.z + b.fZ * 1.7 });
      return 'Placed ' + (name || 'the model') + ' in front of you.';
    },
    summary: function () {
      if (!st) return '';
      return 'Right hand: ' + (st.hands.right || 'empty')
        + ' · Left hand: ' + (st.hands.left || 'empty')
        + ' · Public pack: ' + (st.publicInv.join(', ') || 'empty')
        + ' · Private chest: ' + (st.privateInv.join(', ') || 'empty');
    },
    /* yaw 0: forward increases x, right decreases z. */
    selfTest: function () {
      st = fresh();
      st.gate.move = true;
      keys = { ArrowUp: true };
      step(0.5);
      var forward = st.x > 3;
      keys = { ArrowRight: true };
      var z0 = st.z;
      step(0.5);
      var right = st.z < z0;
      var movedX = st.x, movedZ = st.z;
      keys = {};
      st = fresh();
      var cam = cameraPlane();
      var ahead = project(st.x + 2, st.z, cam);
      var toTheRight = project(st.x + 2, st.z - 1, cam);
      st = fresh();
      keys = { PitchUp: true };
      step(0.25);
      var lookedUp = st.pitch > 0;
      var skyGrows = horizonAt(1000, 0.5, 0) > horizonAt(1000, 0, 0);
      keys = {};
      st.sprites = [];
      api.setOthers([{ x: 4, z: 4, name: 'a' }, { x: 6, z: 3, name: 'b' }]);
      var players = st.sprites.filter(function (s) { return s.kind === 'player'; }).length;
      return {
        forward: forward,
        right: right,
        x: movedX,
        z: movedZ,
        ahead: ahead.tz > 0.5 && Math.abs(ahead.tx) < 0.05,
        rightOnRight: toTheRight.tx > 0 && toTheRight.tz > 0,
        lookedUp: lookedUp,
        skyGrows: skyGrows,
        players: players,
      };
    },
  };

  window.DaiSpace = api;
})();
