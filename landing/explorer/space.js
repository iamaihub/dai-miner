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
  var actionListener = null;
  var spaceId = '';
  var memory = {};

  function fresh() {
    return {
      x: 2.5, z: 2.5, yaw: 0, pitch: 0, y: 0, vy: 0, floor: null,
      pose: 'stand',
      wall: 'stone',
      scene: '',
      sky: '',
      clouds: false,
      theme: '',
      mechanics: '',
      flyUntil: 0,
      rentals: [],
      shop: { accept: ['DAI'], items: [] },
      unlocks: {},
      access: { move: true, talk: true, create: false, take: true },
      gate: { move: true, take: true, create: true, owner: true },
      hands: { left: null, right: null },
      publicInv: loadBag('public'),
      privateInv: loadBag('private'),
      sprites: [
        { kind: 'chest', name: 'chest', x: 3.8, z: 2.95 },
        { kind: 'token', name: 'token', x: 5.7, z: 1.57 },
      ],
    };
  }

  function bagKey(which) {
    var id = String(spaceId || 'local').toLowerCase().replace(/[^a-z0-9]/g, '');
    return 'dai.space.inv.' + id + '.' + which;
  }

  function loadBag(which) {
    try {
      var raw = JSON.parse(localStorage.getItem(bagKey(which)) || '[]');
      return Array.isArray(raw) ? raw : [];
    } catch (e) { return []; }
  }

  function saveBags() {
    try {
      localStorage.setItem(bagKey('public'), JSON.stringify(st.publicInv));
      localStorage.setItem(bagKey('private'), JSON.stringify(st.privateInv));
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
    if (st.flyUntil > Date.now() && keys.SpaceHold) st.vy = 3.4;
    st.vy -= (st.flyUntil > Date.now() ? 3 : 9) * dt;
    st.y += st.vy * dt;
    if (st.y < 0) { st.y = 0; st.vy = 0; }
    if (st.y > 2.4) { st.y = 2.4; st.vy = 0; }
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
    ctx.fillStyle = skyColor();
    ctx.fillRect(0, 0, w, horizon);
    paintClouds(ctx, w, horizon);
    if (st.floor) {
      ctx.drawImage(st.floor, 0, horizon, w, h - horizon);
    } else {
      ctx.fillStyle = floorColor();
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
      ctx.fillStyle = wallInk(side);
      ctx.fillRect(col, top, 1, line);
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      var band = 18;
      var yBand;
      for (yBand = top + (col % band); yBand < top + line; yBand += band) ctx.fillRect(col, yBand, 1, 2);
    }
    var sprites = st.sprites.filter(function (s) {
      return !(s.audience === 'owner' && !st.gate.owner);
    }).map(function (s) {
      var p = project(s.x, s.z, cam);
      return { s: s, tx: p.tx, tz: p.tz };
    }).filter(function (s) { return s.tz > 0.15; });
    sprites.sort(function (a, c) { return c.tz - a.tz; });
    sprites.forEach(function (s) { paintSprite(ctx, s, w, h, horizon, depth); });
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

  function nearestCarry(reach) {
    var best = null;
    var bestD = reach;
    st.sprites.forEach(function (s) {
      if (s.kind === 'player') return;
      if (sketchOf(s).fixed) return;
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

  /* Letters and digits, not Command or Ctrl. The same codes exist on macOS and Windows. */
  function controlFor(e) {
    if (!e || e.metaKey || e.ctrlKey || e.altKey) return null;
    var hold = {
      KeyW: 'ArrowUp', KeyA: 'ArrowLeft', KeyS: 'ArrowDown', KeyD: 'ArrowRight',
      ArrowUp: 'ArrowUp', ArrowDown: 'ArrowDown', ArrowLeft: 'ArrowLeft', ArrowRight: 'ArrowRight',
      KeyQ: 'KeyQ', KeyE: 'KeyE', KeyR: 'PitchUp', KeyF: 'PitchDown',
    }[e.code];
    if (hold) return { hold: hold };
    var act = {
      Space: 'jump', KeyC: 'sit', KeyX: 'lay', KeyT: 'take',
      Digit1: 'left', Digit2: 'right', KeyI: 'pack', KeyP: 'chest',
    }[e.code];
    if (act) return { act: act };
    return null;
  }

  function onKey(e, down) {
    if (!st) return;
    // A focused field, or a hidden world, is not a game controller.
    if (typingTarget(e.target) || spaceHidden()) {
      if (!down) { keys[e.code] = false; keys.SpaceHold = false; }
      return;
    }
    var mapped = controlFor(e);
    if (!mapped) {
      if (!down) keys[e.code] = false;
      return;
    }
    if (mapped.hold) keys[mapped.hold] = down;
    if (e.code === 'Space') keys.SpaceHold = down;
    if (!down || !mapped.act) return;
    if (e.preventDefault) e.preventDefault();
    if (actionListener) { actionListener(mapped.act); return; }
    if (mapped.act === 'jump') api.jump();
    else if (mapped.act === 'sit' || mapped.act === 'lay') api.pose(mapped.act);
    else if (mapped.act === 'take') api.take();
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

  function skyColor() {
    if (st.sky) return st.sky;
    if (st.wall === 'night') return '#141c22';
    if (st.wall === 'minecraft') return '#3d8fd4';
    if (st.wall === 'game') return '#c9d7ee';
    return '#d5e6ea';
  }

  function floorColor() {
    if (st.wall === 'night') return '#2c3832';
    if (st.wall === 'minecraft') return '#5f8f3a';
    if (st.wall === 'game') return '#7d8f78';
    return '#8ea396';
  }

  function wallInk(side) {
    if (st.wall === 'night') return side === 0 ? '#24302c' : '#1a2420';
    if (st.wall === 'minecraft') return side === 0 ? '#6b8f3a' : '#6b4a2a';
    if (st.wall === 'game') return side === 0 ? '#6d645b' : '#534c45';
    return side === 0 ? '#6a756e' : '#556058';
  }

  function paintClouds(ctx, w, horizon) {
    if (!st.clouds || horizon < 8) return;
    ctx.fillStyle = 'rgba(255,255,255,0.94)';
    var blobs = [[0.2, 0.28, 0.14], [0.48, 0.16, 0.18], [0.74, 0.32, 0.12]];
    var i;
    for (i = 0; i < blobs.length; i++) {
      var cx = blobs[i][0] * w;
      var cy = Math.max(12, blobs[i][1] * horizon);
      var rw = blobs[i][2] * w;
      var rh = Math.max(10, horizon * 0.09);
      ctx.beginPath();
      if (ctx.ellipse) ctx.ellipse(cx, cy, rw, rh, 0, 0, Math.PI * 2);
      else ctx.arc(cx, cy, Math.min(rw, rh), 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      if (ctx.ellipse) ctx.ellipse(cx + rw * 0.4, cy + rh * 0.15, rw * 0.62, rh * 0.8, 0, 0, Math.PI * 2);
      else ctx.arc(cx + rw * 0.4, cy, Math.min(rw, rh) * 0.7, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  var PAINTS = ['#dc2626', '#2563eb', '#16a34a', '#f59e0b', '#7c3aed', '#0891b2', '#db2777', '#ea580c'];
  var COLOR_WORDS = {
    red: '#dc2626', blue: '#2563eb', green: '#16a34a', yellow: '#eab308', orange: '#ea580c',
    purple: '#7c3aed', pink: '#db2777', black: '#18181b', white: '#f8fafc', brown: '#92400e',
    gold: '#fbbf24', silver: '#cbd5e1', gray: '#64748b', grey: '#64748b', dark: '#27272a',
  };

  function hash(name) {
    var h = 2166136261;
    var s = String(name || '');
    var i;
    for (i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
    return h >>> 0;
  }

  function hueColor(name) {
    return 'hsl(' + (hash(name) % 360) + ', 58%, 46%)';
  }

  function namedColor(phrase) {
    var keys = Object.keys(COLOR_WORDS);
    var i;
    for (i = 0; i < keys.length; i++) {
      if (new RegExp('\\b' + keys[i] + '\\b', 'i').test(phrase)) return COLOR_WORDS[keys[i]];
    }
    return '';
  }

  function paintOf(phrase) {
    return namedColor(phrase) || PAINTS[hash(phrase) % PAINTS.length];
  }

  /* A picture is built from the words. Wheels, a roof, a crown, legs, or a glow
   * come from what the phrase says. Anything else is still drawn from the phrase,
   * so a new word is a new thing. */
  function compose(phrase) {
    var label = String(phrase || 'thing').toLowerCase().trim();
    var color = paintOf(label);
    if (/\b(water|pond|lake|river|pool|sea|ocean)\b/.test(label)) return waterSketch(namedColor(label) || '#0284c7');
    if (/\b(lamp|torch|lantern|candle|sun|star|fire)\b/.test(label)) return lampSketch(color);
    if (/\b(flower|flowers|mushroom)\b/.test(label)) return flowerSketch(label, color);
    if (st && st.wall === 'minecraft' && /\bblock\b/.test(label)) return boxSketch(label, namedColor(label) || '#5f8f3a');
    if (/\bgrass\b/.test(label)) return grassSketch();
    if (/\b(tree|trees|oak|pine|bush|cactus|plant)\b/.test(label)) return treeSketch(label);
    if (/\b(house|houses|hut|cabin|building|castle|tower|barn|home|shop|church)\b/.test(label)) return buildingSketch(color);
    if (/\b(boat|ship|canoe|yacht)\b/.test(label)) return boatSketch(color);
    if (/\b(bike|bicycle|motorcycle|scooter)\b/.test(label)) return bikeSketch(color);
    if (/\b(car|cars|truck|bus|van|taxi|jeep|sedan|vehicle|cart|wagon|tractor|train|wheel|wheels|automobile)\b/.test(label)) return vehicleSketch(label, color);
    if (/\b(plane|airplane|jet|bird|dragon|butterfly|bat)\b/.test(label)) return flyerSketch(color);
    if (/\b(person|human|humans|people|man|woman|child|kid|visitor|visitors|figure|figures|character|characters|npc|guard|wizard|robot)\b/.test(label)) return personSketch(color);
    if (/\b(dog|cat|horse|cow|wolf|bear|deer|lion|tiger|dinosaur|animal|fish|fox|rabbit)\b/.test(label)) return animalSketch(color);
    if (/\b(chair|stool|bench|sofa|couch|table|desk|bed)\b/.test(label)) return seatSketch(color);
    if (/\b(chest|crate|box|token|coin|gem|cube|block|door)\b/.test(label)) return boxSketch(label, color);
    return seededSketch(label, color);
  }

  function blockTree() {
    return {
      aspect: 0.8, tall: 0.9, fixed: true,
      parts: [
        { u: 0.42, v: 0.48, w: 0.16, h: 0.52, color: '#6b4423' },
        { u: 0.18, v: 0.08, w: 0.64, h: 0.22, color: '#3d8c40' },
        { u: 0.1, v: 0.26, w: 0.8, h: 0.24, color: '#2f7a34' },
      ],
    };
  }

  function realisticTreeSketch() {
    return {
      aspect: 1.05, tall: 1.05, fixed: true, realistic: true,
      parts: [
        { u: 0.46, v: 0.46, w: 0.08, h: 0.54, color: '#6b3a1a' },
        { u: 0.34, v: 0.4, w: 0.16, h: 0.05, color: '#6b3a1a' },
        { u: 0.56, v: 0.36, w: 0.16, h: 0.05, color: '#5c4630' },
        { shape: 'ellipse', u: 0.04, v: 0.18, w: 0.46, h: 0.36, color: '#1f7a3a' },
        { shape: 'ellipse', u: 0.46, v: 0.02, w: 0.5, h: 0.4, color: '#2f9e4f' },
        { shape: 'ellipse', u: 0.24, v: 0.08, w: 0.46, h: 0.32, color: '#4caf50' },
      ],
    };
  }

  function grassSketch() {
    return {
      aspect: 0.7, tall: 0.35, fixed: true,
      parts: [
        { u: 0.2, v: 0.5, w: 0.08, h: 0.45, color: '#4caf50' },
        { u: 0.42, v: 0.32, w: 0.08, h: 0.62, color: '#3d8c40' },
        { u: 0.64, v: 0.46, w: 0.08, h: 0.48, color: '#2f7a34' },
      ],
    };
  }

  function treeSketch(label) {
    if (st && st.wall === 'minecraft' && !/\brealistic\b/.test(label)) return blockTree();
    var leaf = namedColor(label) || '#2f9e4f';
    return {
      aspect: 0.9, tall: 0.86, fixed: true,
      parts: [
        { u: 0.42, v: 0.55, w: 0.16, h: 0.45, color: '#7c4a1e' },
        { shape: 'ellipse', u: 0.06, v: 0.02, w: 0.88, h: 0.62, color: leaf },
      ],
    };
  }

  function flowerSketch(label, color) {
    return {
      aspect: 0.45, tall: 0.62,
      parts: [
        { u: 0.44, v: 0.4, w: 0.12, h: 0.6, color: '#15803d' },
        { shape: 'ellipse', u: 0.18, v: 0.06, w: 0.64, h: 0.4, color: namedColor(label) || '#e11d48' },
      ],
    };
  }

  function buildingSketch(color) {
    return {
      aspect: 1.15, tall: 0.8, fixed: true,
      parts: [
        { u: 0.14, v: 0.4, w: 0.72, h: 0.6, color: '#e7e5e4' },
        { shape: 'roof', u: 0.04, v: 0.08, w: 0.92, h: 0.38, color: color },
        { u: 0.22, v: 0.5, w: 0.16, h: 0.16, color: '#7dd3fc' },
        { u: 0.44, v: 0.64, w: 0.16, h: 0.36, color: '#44403c' },
      ],
    };
  }

  function vehicleSketch(label, color) {
    var long = /\b(truck|bus|van|train)\b/.test(label);
    return {
      aspect: long ? 2.15 : 1.8, tall: 0.5, fixed: true, wheels: true,
      parts: [
        { u: 0.06, v: 0.38, w: long ? 0.88 : 0.78, h: 0.28, color: color },
        { u: long ? 0.48 : 0.28, v: 0.16, w: long ? 0.28 : 0.32, h: 0.24, color: '#dbeafe' },
        { shape: 'ellipse', u: 0.14, v: 0.52, w: 0.2, h: 0.36, color: '#18181b' },
        { shape: 'ellipse', u: long ? 0.68 : 0.58, v: 0.52, w: 0.2, h: 0.36, color: '#18181b' },
      ],
    };
  }

  function bikeSketch(color) {
    return {
      aspect: 1.55, tall: 0.55, fixed: true, wheels: true,
      parts: [
        { u: 0.28, v: 0.4, w: 0.44, h: 0.08, color: color },
        { u: 0.42, v: 0.18, w: 0.06, h: 0.34, color: color },
        { shape: 'ellipse', u: 0.08, v: 0.48, w: 0.26, h: 0.42, color: '#18181b' },
        { shape: 'ellipse', u: 0.66, v: 0.48, w: 0.26, h: 0.42, color: '#18181b' },
      ],
    };
  }

  function flyerSketch(color) {
    return {
      aspect: 1.5, tall: 0.55, fixed: true,
      parts: [
        { shape: 'ellipse', u: 0.28, v: 0.38, w: 0.44, h: 0.28, color: color },
        { u: 0.02, v: 0.42, w: 0.96, h: 0.1, color: color },
        { u: 0.7, v: 0.22, w: 0.12, h: 0.2, color: '#e2e8f0' },
      ],
    };
  }

  function personSketch(color) {
    return {
      aspect: 0.48, tall: 0.84,
      parts: [
        { shape: 'ellipse', u: 0.28, v: 0.02, w: 0.44, h: 0.22, color: '#e7d3b0' },
        { u: 0.26, v: 0.24, w: 0.48, h: 0.36, color: color },
        { u: 0.28, v: 0.6, w: 0.16, h: 0.38, color: '#1f2937' },
        { u: 0.56, v: 0.6, w: 0.16, h: 0.38, color: '#1f2937' },
      ],
    };
  }

  function animalSketch(color) {
    return {
      aspect: 1.25, tall: 0.55,
      parts: [
        { shape: 'ellipse', u: 0.22, v: 0.28, w: 0.56, h: 0.32, color: color },
        { shape: 'ellipse', u: 0.68, v: 0.16, w: 0.24, h: 0.24, color: color },
        { u: 0.28, v: 0.56, w: 0.08, h: 0.36, color: '#44403c' },
        { u: 0.44, v: 0.56, w: 0.08, h: 0.36, color: '#44403c' },
        { u: 0.58, v: 0.56, w: 0.08, h: 0.36, color: '#44403c' },
      ],
    };
  }

  function boatSketch(color) {
    return {
      aspect: 1.6, tall: 0.45, fixed: true,
      parts: [
        { shape: 'roof', u: 0.06, v: 0.48, w: 0.88, h: 0.36, color: color },
        { u: 0.4, v: 0.16, w: 0.08, h: 0.36, color: '#44403c' },
      ],
    };
  }

  function seatSketch(color) {
    return {
      aspect: 0.85, tall: 0.7,
      parts: [
        { u: 0.12, v: 0.36, w: 0.76, h: 0.14, color: color },
        { u: 0.16, v: 0.12, w: 0.12, h: 0.28, color: color },
        { u: 0.16, v: 0.5, w: 0.1, h: 0.4, color: '#44403c' },
        { u: 0.72, v: 0.5, w: 0.1, h: 0.4, color: '#44403c' },
      ],
    };
  }

  function boxSketch(label, color) {
    var coin = /\b(token|coin|gem)\b/.test(label);
    if (coin) {
      return {
        aspect: 0.5, tall: 0.4,
        parts: [{ shape: 'ellipse', u: 0.12, v: 0.16, w: 0.76, h: 0.68, color: namedColor(label) || '#facc15' }],
      };
    }
    var wood = namedColor(label) || '#92400e';
    return {
      aspect: 0.9, tall: 0.6, fixed: /\b(chest|door)\b/.test(label),
      parts: [
        { u: 0.1, v: 0.28, w: 0.8, h: 0.64, color: wood },
        { u: 0.1, v: 0.48, w: 0.8, h: 0.1, color: '#fbbf24' },
      ],
    };
  }

  function lampSketch(color) {
    return {
      aspect: 0.35, tall: 0.75,
      parts: [
        { u: 0.42, v: 0.32, w: 0.16, h: 0.68, color: '#44403c' },
        { shape: 'ellipse', u: 0.12, v: 0.04, w: 0.76, h: 0.32, color: color || '#fde68a' },
      ],
    };
  }

  function waterSketch(color) {
    return {
      aspect: 1.6, tall: 0.28, fixed: true,
      parts: [{ shape: 'ellipse', u: 0.02, v: 0.2, w: 0.96, h: 0.6, color: color || '#0284c7' }],
    };
  }

  function seededSketch(label, color) {
    var h = hash(label);
    var alt = hueColor(label + ':');
    return {
      aspect: 0.75 + (h % 8) * 0.08,
      tall: 0.6 + (h % 4) * 0.05,
      label: label,
      parts: [
        { u: 0.16 + (h % 8) / 100, v: 0.28, w: 0.62, h: 0.3, color: color },
        { u: 0.3, v: 0.56, w: 0.12, h: 0.38, color: alt },
        { u: 0.56, v: 0.56, w: 0.12, h: 0.38, color: alt },
        { shape: 'ellipse', u: 0.34, v: 0.06, w: 0.3, h: 0.24, color: color },
      ],
    };
  }

  function sketchOf(sprite) {
    if (sprite && sprite.sketch) return sprite.sketch;
    if (sprite && sprite.kind === 'player') return personSketch('#dbe7ff');
    if (sprite && sprite.kind === 'model') return seededSketch(sprite.name || 'model', '#c4b5fd');
    return compose((sprite && (sprite.name || sprite.kind)) || 'thing');
  }

  function columnSpan(part, u) {
    if (u < part.u || u > part.u + part.w) return null;
    if (part.shape === 'ellipse') {
      var cx = part.u + part.w / 2;
      var rx = part.w / 2 || 0.001;
      var dx = (u - cx) / rx;
      if (dx * dx > 1) return null;
      var dy = Math.sqrt(1 - dx * dx);
      var cy = part.v + part.h / 2;
      var ry = part.h / 2;
      return { a: cy - dy * ry, b: cy + dy * ry };
    }
    if (part.shape === 'roof') {
      var t = (u - part.u) / (part.w || 1);
      var rise = 1 - Math.abs(t - 0.5) * 2;
      return { a: part.v + (1 - rise) * part.h, b: part.v + part.h };
    }
    return { a: part.v, b: part.v + part.h };
  }

  function paintSprite(ctx, spr, w, h, horizon, depth) {
    var sketch = sketchOf(spr.s);
    var sh = Math.abs(h / spr.tz) * (sketch.tall || 0.72);
    var sw = sh * (sketch.aspect || 0.8);
    var foot = sketch.fixed && sketch.tall < 0.35 ? 0.25 : 0.82;
    var sx = (w / 2) * (1 + spr.tx / spr.tz) - sw / 2;
    var sy = horizon - sh * foot;
    var x0 = Math.max(0, Math.floor(sx));
    var x1 = Math.min(w, Math.ceil(sx + sw));
    var x;
    for (x = x0; x < x1; x++) {
      if (spr.tz >= depth[x]) continue;
      var u = (x - sx) / sw;
      var i;
      for (i = 0; i < sketch.parts.length; i++) {
        var span = columnSpan(sketch.parts[i], u);
        if (!span) continue;
        var top = Math.floor(sy + span.a * sh);
        var bot = Math.floor(sy + span.b * sh);
        ctx.fillStyle = sketch.parts[i].color;
        ctx.fillRect(x, top, 1, Math.max(1, bot - top));
      }
    }
    var picture = spr.s.media && spr.s.media.image;
    var center = Math.floor(sx + sw / 2);
    if (picture && picture.width && center >= 0 && center < w && spr.tz < depth[center]) {
      ctx.drawImage(picture, sx, sy, sw, sh);
    }
    if (sketch.label) {
      var mid = Math.floor(sx + sw / 2);
      if (mid >= 0 && mid < w && spr.tz < depth[mid]) {
        ctx.fillStyle = '#1c1917';
        ctx.font = Math.max(11, Math.floor(sh * 0.18)) + 'px sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(sketch.label, sx + sw / 2, Math.max(14, sy - 4));
      }
    }
  }

  function mediaSketch(card) {
    var label = String((card && (card.title || card.file)) || 'file');
    var params = (card && card.parameters) || {};
    var color = params.tint || (card && card.kind === 'sound' ? '#0f766e' : '#c4b5fd');
    var sketch;
    if (card && card.kind === 'sound') {
      sketch = {
        aspect: 0.7, tall: 0.5, fixed: true, label: label,
        parts: [
          { u: 0.2, v: 0.25, w: 0.6, h: 0.5, color: color },
          { shape: 'ellipse', u: 0.32, v: 0.34, w: 0.36, h: 0.28, color: '#1c1917' },
        ],
      };
    } else if (card && card.kind === 'texture') {
      sketch = {
        aspect: 1.1, tall: 0.7, fixed: true, label: label,
        parts: [{ u: 0.08, v: 0.12, w: 0.84, h: 0.76, color: color }],
      };
    } else {
      sketch = seededSketch(label, color);
      sketch.label = label;
    }
    var scale = Number(params.scale);
    if (scale > 0) sketch.tall = Math.max(0.25, Math.min(2.2, sketch.tall * scale));
    if (params.animation) sketch.animation = String(params.animation);
    return sketch;
  }

  function placeShared(card) {
    if (!st) return 'The space is not open.';
    if (!st.gate.create) return denied();
    if (!card) return '';
    var sketch = mediaSketch(card);
    var placed = st.sprites.filter(function (s) { return s.media; }).length;
    var b = basis();
    var side = ((placed % 5) - 2) * 0.8;
    var x = st.x + b.fX * 1.8 + b.rX * side;
    var z = st.z + b.fZ * 1.8 + b.rZ * side;
    if (x < 1.2) x = 1.2;
    if (x > 8.8) x = 8.8;
    if (z < 1.2) z = 1.2;
    if (z > 8.8) z = 8.8;
    var name = card.title || card.file || card.kind || 'file';
    st.sprites.push({
      kind: card.kind === 'texture' ? 'texture' : (card.kind === 'sound' ? 'sound' : 'model'),
      name: name,
      sketch: sketch,
      file: card.file || '',
      media: card,
      x: x,
      z: z,
    });
    var extra = [];
    if (card.parameters && card.parameters.scale) extra.push('scale ' + card.parameters.scale);
    if (card.parameters && card.parameters.animation) extra.push(card.parameters.animation);
    var line = (card.file || name) + ' is in front of you.';
    if (extra.length) line += ' ' + extra.join(', ') + '.';
    return line;
  }

  function howMany(text) {
    var t = String(text || '').replace(/\b3\s*d\b/gi, ' ').replace(/\bthree[-\s]?d(?:imensional)?\b/gi, ' ');
    var words = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
    var m = t.match(/\b(\d+)\b/);
    if (m) return Math.max(1, Math.min(8, parseInt(m[1], 10)));
    var w = t.toLowerCase().match(/\b(one|two|three|four|five|six)\b/);
    if (w) return words[w[1]];
    if (/\b(some|few|several|forest)\b/i.test(t)) return 4;
    return 1;
  }

  function nounPhrases(text) {
    var cleaned = String(text || '')
      .replace(/\b(please|can you|could you|add|create|build|place|spawn|put|make|give|remove|delete|clear|empty|me|a|an|the|some|it|this|that|is|into|to|in|front|of|here|there|3d|three|dimensional|now|my|game|arena|space|room|scene|world|with|only|owner|visible|just|look|more|realistic|detailed|bigger|larger|huge|taller|smaller|tiny|shorter|little|blocky|pixelated|pixel)\b/gi, ' ')
      .replace(/\b(\d+|one|two|three|four|five|six)\b/gi, ' ')
      .replace(/[^a-z0-9 '-]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return [];
    return cleaned.split(/\s+and\s+|,\s*/).map(function (part) { return part.trim(); }).filter(Boolean);
  }

  function titleOf(text) {
    var name = String(text || '')
      .replace(/\b(please|can you|could you|make|turn|change|build|create|it|this|into|a|an|the|3d|three|dimensional|game|arena|space|room|scene|world|now|my)\b/gi, ' ')
      .replace(/[^a-z0-9 ]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!name) return '';
    return name.replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
  }

  function denied() {
    return 'Visitors cannot create here. You can look and use what is already here.';
  }

  function stem(name) {
    var s = String(name || '').toLowerCase();
    if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) return s.slice(0, -1);
    return s;
  }

  function sameThing(a, b) {
    return stem(a) === stem(b);
  }

  function normalizeModifiers(extra) {
    var src = extra && typeof extra === 'object' ? extra : {};
    var scale = Number(src.scale);
    if (!isFinite(scale) || scale <= 0) scale = 1;
    if (scale < 0.25) scale = 0.25;
    if (scale > 3) scale = 3;
    var style = src.style === 'realistic' || src.style === 'block' ? src.style : '';
    var adjectives = [];
    if (Array.isArray(src.adjectives)) {
      src.adjectives.forEach(function (word) {
        if (adjectives.length >= 8) return;
        var clean = String(word || '').slice(0, 24);
        if (clean) adjectives.push(clean);
      });
    }
    return {
      audience: src.audience === 'owner' ? 'owner' : 'all',
      scale: scale,
      style: style,
      adjectives: adjectives,
    };
  }

  function scaleSketch(sketch, scale) {
    var next = JSON.parse(JSON.stringify(sketch || {}));
    next.scale = (Number(next.scale) || 1) * scale;
    next.tall = Math.max(0.2, Math.min(2.4, (Number(next.tall) || 0.72) * scale));
    next.aspect = Math.max(0.2, Math.min(3, (Number(next.aspect) || 0.8) * scale));
    return next;
  }

  function sketchForStyle(phrase, style) {
    if (style === 'realistic' && /\btree|oak|pine|bush|plant\b/.test(phrase)) return realisticTreeSketch();
    if (style === 'block' && /\btree|oak|pine|bush|plant\b/.test(phrase)) return blockTree();
    if (style === 'realistic') {
      var next = compose(phrase + ' realistic');
      next.realistic = true;
      return next;
    }
    if (style === 'block') return boxSketch(phrase, '#6b8f3a');
    return null;
  }

  function placePhrase(phrase, n, audience, extra) {
    var mod = normalizeModifiers(extra);
    if (audience === 'owner') mod.audience = 'owner';
    var sketch = sketchForStyle(phrase, mod.style) || compose(phrase);
    if (mod.scale !== 1) sketch = scaleSketch(sketch, mod.scale);
    var b = basis();
    var i;
    for (i = 0; i < n; i++) {
      var side = (i - (n - 1) / 2) * 0.85;
      var x = st.x + b.fX * (1.6 + (i % 2) * 0.45) + b.rX * side;
      var z = st.z + b.fZ * (1.6 + (i % 2) * 0.45) + b.rZ * side;
      if (x < 1.2) x = 1.2;
      if (x > 8.8) x = 8.8;
      if (z < 1.2) z = 1.2;
      if (z > 8.8) z = 8.8;
      st.sprites.push({
        kind: 'thing', name: phrase, sketch: sketch, x: x, z: z,
        audience: mod.audience,
        modifiers: {
          audience: mod.audience,
          scale: mod.scale,
          style: mod.style,
          adjectives: mod.adjectives.slice(),
        },
        realistic: mod.style === 'realistic',
      });
    }
  }

  function adjectiveMods(low) {
    var scale = 1;
    var style = '';
    var adjectives = [];
    if (/\bhuge\b/.test(low)) { scale = 1.8; adjectives.push('huge'); }
    else if (/\btaller\b/.test(low)) { scale = 1.45; adjectives.push('taller'); }
    else if (/\b(bigger|larger)\b/.test(low)) { scale = 1.6; adjectives.push('bigger'); }
    if (/\btiny\b/.test(low)) { scale = 0.4; adjectives.push('tiny'); }
    else if (/\bshorter\b/.test(low)) { scale = 0.7; adjectives.push('shorter'); }
    else if (/\b(smaller|little)\b/.test(low)) { scale = 0.55; adjectives.push('smaller'); }
    if (/\b(realistic|detailed)\b/.test(low)) { style = 'realistic'; adjectives.push('realistic'); }
    else if (/\b(blocky|pixelated|pixel)\b/.test(low)) { style = 'block'; adjectives.push('blocky'); }
    return { audience: 'all', scale: scale, style: style, adjectives: adjectives };
  }

  function audienceOf(low) {
    if (/\bonly (me|the owner|owner)\b/.test(low) || /\bvisible only to me\b/.test(low) || /\bjust (for|to) me\b/.test(low)) return 'owner';
    return 'all';
  }

  function scenicPhrase(phrase) {
    var p = String(phrase || '').toLowerCase().trim();
    if (/^(sky|skies|cloud|clouds|minecraft|blue|dark|night|black|bright|day)$/.test(p)) return true;
    return /\b(sky|clouds?|minecraft)\b/.test(p);
  }

  function objectPhrases(raw) {
    return nounPhrases(raw).filter(function (phrase) { return !scenicPhrase(phrase); });
  }

  function applySky(low) {
    var changed = false;
    if (/\bsky\b/.test(low) && /\b(dark|night|black)\b/.test(low)) {
      st.wall = 'night';
      st.sky = '#141c22';
      changed = true;
    } else if (/\bsky\b/.test(low) && /\bblue\b/.test(low)) {
      st.sky = '#3d8fd4';
      changed = true;
    } else if (/\bsky\b/.test(low)) {
      changed = true;
    }
    if (/\bclouds?\b/.test(low)) { st.clouds = true; changed = true; }
    return changed;
  }

  function skyLine() {
    var bits = [];
    if (st.sky === '#3d8fd4') bits.push('The sky is blue.');
    else if (st.sky === '#141c22') bits.push('The sky is dark.');
    if (st.clouds) bits.push('Clouds are overhead.');
    return bits.join(' ');
  }

  function subjectOf(text) {
    var m = String(text || '').toLowerCase().match(/\b(tree|trees|oak|pine|bush|bushes|house|car|dragon|bird|birds|grass|person|block|flower)\b/);
    if (m) return stem(m[1]);
    var names = objectPhrases(text);
    return names[0] || '';
  }

  function placedLine(phrase, n) {
    if (n > 1) return n + ' ' + phrase + ' are in front of you.';
    return (/^[aeiou]/.test(phrase) ? 'An ' : 'A ') + phrase + ' is in front of you.';
  }

  function makeGame(raw, audience) {
    st.wall = 'game';
    st.mechanics = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    var title = titleOf(raw.replace(/\bmake\s+(the\s+)?sky\b[^.]*/ig, ' ').replace(/\bwith\s+clouds?\b/ig, ' '));
    st.scene = title;
    var names = objectPhrases(raw);
    var n = howMany(raw);
    names.forEach(function (phrase) { placePhrase(phrase, n, audience); });
    var called = title ? (': ' + title) : '';
    var sky = skyLine();
    if (!names.length) return 'This room is a 3D game now' + called + '. ' + (sky || 'Name a thing and it is added.');
    return 'This room is a 3D game now' + called + '. ' + names.map(function (phrase) { return placedLine(phrase, n); }).join(' ') + (sky ? ' ' + sky : '');
  }

  function makeMinecraft(raw, audience) {
    st.wall = 'minecraft';
    st.theme = 'minecraft';
    st.scene = 'Minecraft';
    st.mechanics = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!st.sky) st.sky = '#3d8fd4';
    var names = objectPhrases(raw);
    var n = howMany(raw);
    if (!names.length) {
      placePhrase('tree', 1, audience);
      placePhrase('grass block', 1, audience);
    } else {
      names.forEach(function (phrase) { placePhrase(phrase, n, audience); });
    }
    return 'This room is Minecraft. ' + (skyLine() || 'The sky is blue.');
  }

  function restyleNamed(raw) {
    var name = subjectOf(raw);
    if (!name) return 'Say what should change.';
    var item = nearestNamed(name);
    if (!item) return 'There is no ' + name + ' here to change.';
    if (/\btree|oak|pine|bush|plant\b/.test(name)) item.sketch = realisticTreeSketch();
    else {
      var next = compose(name + ' realistic');
      next.realistic = true;
      item.sketch = next;
    }
    item.realistic = true;
    mergeModifiers(item, { audience: item.audience || 'all', scale: 1, style: 'realistic', adjectives: ['realistic'] });
    return 'The ' + stem(name) + ' looks more realistic.';
  }

  function applyStyleTo(item, style) {
    var name = item.name || item.kind || 'thing';
    var next = sketchForStyle(name, style);
    if (!next) return;
    item.sketch = next;
    item.realistic = style === 'realistic';
  }

  function applyScaleTo(item, scale) {
    item.sketch = scaleSketch(sketchOf(item), scale);
  }

  function nearestContent() {
    var best = null;
    var bestD = 99;
    st.sprites.forEach(function (s) {
      if (s.kind === 'player' || s.kind === 'chest' || s.kind === 'token') return;
      var d = Math.hypot(s.x - st.x, s.z - st.z);
      if (d < bestD) { best = s; bestD = d; }
    });
    return best;
  }

  function mergeModifiers(item, mod) {
    var prev = item.modifiers || { audience: item.audience || 'all', scale: 1, style: '', adjectives: [] };
    var adjectives = (prev.adjectives || []).concat(mod.adjectives || []);
    item.modifiers = {
      audience: mod.audience === 'owner' ? 'owner' : (prev.audience || 'all'),
      scale: mod.scale && mod.scale !== 1 ? (Number(prev.scale) || 1) * mod.scale : (Number(prev.scale) || 1),
      style: mod.style || prev.style || '',
      adjectives: adjectives.slice(0, 8),
    };
    if (item.modifiers.audience === 'owner') item.audience = 'owner';
  }

  function modifyByAdjectives(raw, adj) {
    var name = subjectOf(raw);
    var item = name ? nearestNamed(name) : nearestContent();
    if (!item) return name ? ('There is no ' + name + ' here to change.') : 'Say what should change.';
    if (adj.style) applyStyleTo(item, adj.style);
    if (adj.scale !== 1) applyScaleTo(item, adj.scale);
    mergeModifiers(item, adj);
    var bits = [];
    if (adj.style === 'realistic') bits.push('looks more realistic');
    if (adj.style === 'block') bits.push('looks blocky');
    if (adj.scale > 1) bits.push('is bigger');
    if (adj.scale < 1) bits.push('is smaller');
    return 'The ' + stem(item.name || name) + ' ' + (bits.join(' and ') || 'changed') + '.';
  }

  function syncFly() {
    var now = Date.now();
    var max = 0;
    (st.rentals || []).forEach(function (rent) {
      if (!rent || !(rent.until > now)) return;
      if ((rent.grants || []).indexOf('fly') < 0) return;
      if (rent.until > max) max = rent.until;
    });
    if (max > (st.flyUntil || 0)) st.flyUntil = max;
  }

  function attachRent(objectName, grants, minutes) {
    if (!st.rentals) st.rentals = [];
    var span = Math.max(1, Math.min(24 * 60, Number(minutes) || 10));
    var until = Date.now() + span * 60 * 1000;
    var list = (grants || []).map(function (grant) { return String(grant || '').toLowerCase(); })
      .filter(function (grant) { return grant === 'fly' || grant === 'ride' || grant === 'use' || grant === 'sit'; });
    if (!list.length) list = ['use'];
    var rec = { object: String(objectName || 'object').slice(0, 60), grants: list, until: until, minutes: span };
    st.rentals.push(rec);
    var item = nearestNamed(rec.object);
    if (item) item.rent = { grants: list.slice(), until: until, minutes: span };
    syncFly();
    return rec;
  }

  function activeRent(name, grant) {
    var now = Date.now();
    var hit = null;
    (st.rentals || []).forEach(function (rent) {
      if (!rent || !(rent.until > now)) return;
      if (grant && (rent.grants || []).indexOf(grant) < 0) return;
      if (name && !sameThing(rent.object, name) && String(rent.object).toLowerCase().indexOf(String(name).toLowerCase()) < 0) return;
      hit = rent;
    });
    return hit;
  }

  function minutesOf(low) {
    var m = String(low || '').match(/\b(\d+)\s*(?:min|mins|minute|minutes)\b/);
    if (m) return Math.max(1, Math.min(24 * 60, parseInt(m[1], 10)));
    return 10;
  }

  function grantRent(objectName, grants, minutes) {
    var name = String(objectName || '').trim();
    if (!name) return 'Say which object to rent.';
    var rec = attachRent(name, grants, minutes);
    if (rec.grants.indexOf('fly') >= 0) return 'The ' + stem(rec.object) + ' is rented. Hold Space to fly.';
    return 'The ' + stem(rec.object) + ' is rented.';
  }

  function rentObject(raw) {
    var known = String(raw || '').toLowerCase().match(/\b(tree|oak|pine|bush|house|car|dragon|bird|grass|person|block|flower|horse|castle|boat|dog|cat|bike|plane)\b/);
    if (known) return known[1];
    var cleaned = String(raw || '').toLowerCase()
      .replace(/\b(please|can|you|rent|fly|ride|use|sit|for|minute|minutes|min|mins|to|the|a|an|let|me|on|of|and|this|that|with)\b/g, ' ')
      .replace(/\b\d+\b/g, ' ')
      .replace(/[^a-z0-9 '.-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return (cleaned.split(' ')[0] || '');
  }

  function rentNamed(raw, low) {
    if (!st.gate.create) return denied();
    var name = rentObject(raw);
    if (!name) return 'Say which object to rent.';
    var grants = [];
    if (/\bfly\b/.test(low)) grants.push('fly');
    if (/\bride\b/.test(low)) grants.push('ride');
    if (/\bsit\b/.test(low)) grants.push('sit');
    if (!grants.length) grants.push('use');
    return grantRent(name, grants, minutesOf(low));
  }

  function clipOpName(value) {
    return String(value || '').replace(/[^a-z0-9 '.-]/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 48);
  }

  function applyOps(list) {
    if (!st) return 'The space is not open.';
    if (!st.gate.create) return denied();
    if (!Array.isArray(list) || !list.length) return null;
    var notes = [];
    list.forEach(function (op) {
      if (!op || typeof op !== 'object') return;
      if (op.op === 'terrain') {
        var sky = String(op.sky || '').toLowerCase();
        if (sky === 'blue') st.sky = '#3d8fd4';
        else if (sky === 'night' || sky === 'dark') { st.sky = '#141c22'; st.wall = 'night'; }
        if (op.clouds) st.clouds = true;
        var theme = String(op.theme || '').toLowerCase();
        if (theme === 'minecraft') {
          st.wall = 'minecraft';
          st.theme = 'minecraft';
          if (!st.sky) st.sky = '#3d8fd4';
          if (!st.scene) st.scene = 'Minecraft';
        } else if (theme === 'game') st.wall = 'game';
        else if (theme === 'night') { st.wall = 'night'; if (!st.sky) st.sky = '#141c22'; }
        else if (theme === 'stone') st.wall = 'stone';
        var skyNote = skyLine();
        if (skyNote) notes.push(skyNote);
      } else if (op.op === 'layout') {
        var title = clipOpName(op.scene);
        if (!title) return;
        st.scene = title.replace(/\b[a-z]/g, function (c) { return c.toUpperCase(); });
        if (!st.wall || st.wall === 'stone') st.wall = 'game';
        notes.push(st.scene);
      } else if (op.op === 'mechanics') {
        var text = String(op.text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
        if (!text) return;
        st.mechanics = text;
        notes.push(text);
      } else if (op.op === 'add') {
        var added = clipOpName(op.name).toLowerCase();
        if (!added) return;
        var count = Math.max(1, Math.min(8, Number(op.count) || 1));
        var mod = normalizeModifiers(op.modifiers);
        placePhrase(added, count, mod.audience, mod);
        notes.push(placedLine(added, count));
      } else if (op.op === 'modify') {
        notes.push(modifyByAdjectives(op.name, normalizeModifiers(op.modifiers)));
      } else if (op.op === 'remove') {
        var gone = clipOpName(op.name);
        if (gone) notes.push(doRemove(op.all ? ('all ' + gone) : gone, gone));
      } else if (op.op === 'clear') {
        notes.push(doRemove('clear', ''));
      } else if (op.op === 'rent') {
        notes.push(grantRent(op.object, op.grants, op.minutes));
      }
    });
    var line = notes.filter(Boolean).join(' ');
    return line || null;
  }

  function shopBlock(low) {
    var items = (st.shop && st.shop.items) || [];
    var i;
    for (i = 0; i < items.length; i++) {
      var item = items[i];
      var name = String(item.name || '').toLowerCase();
      if (!name) continue;
      if (low.indexOf(name) < 0 && low.indexOf(stem(name)) < 0) continue;
      if (st.unlocks && st.unlocks[item.id]) return null;
      return item.name + ' costs ' + item.price + ' ' + (item.currency || 'DAI') + '. Pay in the shop, then it unlocks.';
    }
    return null;
  }

  function nearestNamed(name) {
    var best = null;
    var bestD = 99;
    st.sprites.forEach(function (s) {
      if (s.kind === 'player') return;
      if (!sameThing(s.name, name) && !sameThing(s.kind, name)) return;
      var d = Math.hypot(s.x - st.x, s.z - st.z);
      if (d < bestD) { best = s; bestD = d; }
    });
    return best;
  }

  function doRemove(low, raw) {
    var names = nounPhrases(raw);
    if (/\b(clear|empty)\b/.test(low) && !names.length) {
      var kept = st.sprites.filter(function (s) { return s.kind === 'player'; });
      var n = st.sprites.length - kept.length;
      st.sprites = kept;
      st.wall = 'stone';
      st.scene = '';
      return n ? 'Cleared the room.' : 'The room is already clear.';
    }
    if (!names.length) return 'Say what to remove.';
    var name = names[0];
    var all = /\b(all|every|everything)\b/.test(low) || /s$/.test(name);
    var gone = 0;
    if (all) {
      var before = st.sprites.length;
      st.sprites = st.sprites.filter(function (s) {
        return s.kind === 'player' || (!sameThing(s.name, name) && !sameThing(s.kind, name));
      });
      gone = before - st.sprites.length;
    } else {
      var item = nearestNamed(name);
      if (item) {
        st.sprites = st.sprites.filter(function (s) { return s !== item; });
        gone = 1;
      }
    }
    if (!gone) return 'There is no ' + name + ' here.';
    return gone > 1 ? ('Removed the ' + name + '.') : ('Removed the ' + stem(name) + '.');
  }

  function interpret(text) {
    var raw = String(text || '').trim();
    if (!raw || !st) return null;
    var low = raw.toLowerCase();
    var sceneVerb = /\b(make|turn|change)\b/.test(low);
    var placeVerb = /\b(add|create|build|place|spawn|put|give)\b/.test(low);
    var removeVerb = /\b(remove|delete|clear|empty)\b/.test(low);
    if (/\b(use|fly|ride|rent)\b/.test(low)) {
      var blocked = shopBlock(low);
      if (blocked) return blocked;
      var granting = /\brent\b/.test(low) || /\b(for|minute|minutes)\b/.test(low);
      var asked = subjectOf(raw);
      var rented = asked && activeRent(asked, /\b(fly|ride)\b/.test(low) ? 'fly' : '');
      if (!rented && !granting && /\b(fly|ride)\b/.test(low)) rented = activeRent('', 'fly');
      if (!granting && rented && /\b(fly|ride)\b/.test(low)) return 'You can fly the ' + stem(rented.object) + '. Hold Space.';
      if (!granting && st.flyUntil > Date.now() && /\b(fly|ride)\b/.test(low)) return 'You can fly. Hold Space.';
      if (granting) return rentNamed(raw, low);
    }
    if (!sceneVerb && !placeVerb && !removeVerb) return null;
    if (!st.gate.create) return denied();
    if (removeVerb && !placeVerb) return doRemove(low, raw);
    var audience = audienceOf(low);
    var sky = applySky(low);
    var adj = adjectiveMods(low);
    if (sceneVerb && !placeVerb && adj.style === 'realistic' && adj.scale === 1) return restyleNamed(raw);
    if (sceneVerb && !placeVerb && (adj.scale !== 1 || adj.style)) return modifyByAdjectives(raw, adj);
    if (/\b(forest|woods)\b/.test(low)) {
      st.mechanics = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 240);
      placePhrase('tree', 3, audience, adj);
      placePhrase('bush', 2, audience, adj);
      placePhrase('grass', 2, audience, adj);
      placePhrase('bird', 2, audience, adj);
      var who = audience === 'owner' ? ' Only you can see it.' : '';
      return 'A forest is in front of you: trees, bushes, grass, and birds.' + who;
    }
    if (/\bminecraft\b/.test(low)) return makeMinecraft(raw, audience);
    var names = objectPhrases(raw);
    var onlyLight = !names.length || names.every(function (p) { return /^(dark|darker|night|dim|bright|day|morning|lit)$/.test(p); });
    if (sceneVerb && onlyLight && /\b(dark|night|dim)\b/.test(low) && !sky) { st.wall = 'night'; st.sky = '#141c22'; return 'The room is dark.'; }
    if (sceneVerb && onlyLight && /\b(bright|day|morning)\b/.test(low) && !/\bsky\b/.test(low)) { st.wall = 'stone'; st.sky = ''; return 'The room is lit.'; }
    if (!names.length && sky) return skyLine() || 'The sky changed.';
    if (/\b(game|arena)\b/.test(low)) return makeGame(raw, audience);
    if (!names.length) return sky ? (skyLine() || 'The sky changed.') : 'Name a thing and it is added.';
    var n = howMany(raw);
    names.forEach(function (phrase) { placePhrase(phrase, n, audience, adj); });
    var line = names.map(function (phrase) { return placedLine(phrase, n); }).join(' ');
    if (audience === 'owner') line += ' Only you can see it.';
    if (skyLine()) line += ' ' + skyLine();
    return line;
  }

  function plainSprite(s) {
    return {
      kind: s.kind, name: s.name, x: s.x, z: s.z,
      audience: s.audience || 'all',
      modifiers: s.modifiers || {
        audience: s.audience || 'all',
        scale: 1,
        style: s.realistic ? 'realistic' : '',
        adjectives: [],
      },
      rent: s.rent || null,
      sketch: s.sketch || null,
      file: s.file || '',
      realistic: !!s.realistic,
    };
  }

  function exportState() {
    if (!st) return null;
    return {
      space: spaceId,
      x: st.x, z: st.z, yaw: st.yaw, pitch: st.pitch,
      wall: st.wall, scene: st.scene, sky: st.sky || '', clouds: !!st.clouds,
      theme: st.theme || '', mechanics: st.mechanics || '', flyUntil: st.flyUntil || 0,
      rentals: (st.rentals || []).slice(),
      sprites: st.sprites.filter(function (s) { return s.kind !== 'player'; }).map(plainSprite),
      shop: st.shop || { accept: ['DAI'], items: [] },
      unlocks: st.unlocks || {},
      access: st.access || { move: true, talk: true, create: false, take: true },
    };
  }

  function keep(id) {
    if (st && spaceId) memory[spaceId] = exportState();
    spaceId = id || '';
  }

  function importState(state, id) {
    if (id) spaceId = id;
    st = fresh();
    var src = state || memory[spaceId] || null;
    if (!src) {
      if (spaceId) memory[spaceId] = exportState();
      return;
    }
    st.x = Number(src.x) || st.x;
    st.z = Number(src.z) || st.z;
    st.yaw = Number(src.yaw) || 0;
    st.pitch = Number(src.pitch) || 0;
    st.wall = src.wall || 'stone';
    st.scene = src.scene || '';
    st.sky = src.sky || '';
    st.clouds = !!src.clouds;
    st.theme = src.theme || '';
    st.mechanics = src.mechanics || '';
    st.flyUntil = Number(src.flyUntil) || 0;
    st.rentals = Array.isArray(src.rentals) ? src.rentals.map(function (rent) {
      return {
        object: String(rent.object || ''),
        grants: Array.isArray(rent.grants) ? rent.grants.slice() : [],
        until: Number(rent.until) || 0,
        minutes: Number(rent.minutes) || 0,
      };
    }) : [];
    st.shop = src.shop || { accept: ['DAI'], items: [] };
    st.unlocks = src.unlocks || {};
    st.access = src.access || st.access;
    if (Array.isArray(src.sprites)) {
      st.sprites = src.sprites.filter(function (s) { return s && s.kind !== 'player'; }).map(function (s) {
        return {
          kind: s.kind || 'thing',
          name: s.name || 'thing',
          x: Number(s.x) || 2,
          z: Number(s.z) || 2,
          audience: s.audience === 'owner' ? 'owner' : 'all',
          modifiers: s.modifiers || null,
          rent: s.rent || null,
          sketch: s.sketch || null,
          file: s.file || '',
          realistic: !!s.realistic,
        };
      });
    }
    if (spaceId) memory[spaceId] = exportState();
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
    setAccess: function (access) { if (st && access) st.access = access; },
    setAction: function (fn) { actionListener = typeof fn === 'function' ? fn : null; },
    controlFor: controlFor,
    sky: function () { return (st && st.sky) || ''; },
    clouds: function () { return !!(st && st.clouds); },
    seen: function () {
      if (!st) return [];
      return st.sprites.filter(function (s) {
        if (s.kind === 'player') return false;
        if (s.audience === 'owner' && !st.gate.owner) return false;
        return true;
      }).map(function (s) { return s.kind + ':' + s.name; });
    },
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
      var item = nearestCarry(1.5);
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
      var chest = nearestNamed('chest');
      if (!chest || !st) return false;
      return Math.hypot(chest.x - st.x, chest.z - st.z) < 1.6;
    },
    createFromSpeech: function (text) {
      return interpret(text) || 'Say what to put here: a tree, a house, a rock, or a game.';
    },
    interpret: function (text) { return interpret(text); },
    applyOps: function (ops) { return applyOps(ops); },
    rentals: function () { return st && st.rentals ? st.rentals.slice() : []; },
    mechanics: function () { return (st && st.mechanics) || ''; },
    props: function () {
      if (!st) return [];
      return st.sprites.filter(function (s) { return s.kind !== 'player'; }).map(function (s) {
        return s.kind + ':' + s.name;
      });
    },
    sketchFor: function (name) {
      if (!st) return null;
      var hit = null;
      st.sprites.forEach(function (s) {
        if (!hit && (sameThing(s.name, name) || sameThing(s.kind, name))) hit = s;
      });
      return hit ? sketchOf(hit) : null;
    },
    sceneName: function () { return (st && st.scene) || ''; },
    exportState: function () { return exportState(); },
    importState: function (state, id) { importState(state, id); },
    keep: function (id) { keep(id); },
    shop: function () { return st && st.shop ? st.shop : { accept: ['DAI'], items: [] }; },
    unlocked: function (id) { return !!(st && st.unlocks && st.unlocks[id]); },
    setShop: function (shop) { if (st) st.shop = shop || { accept: ['DAI'], items: [] }; },
    unlock: function (id, minutes) {
      if (!st || !id) return '';
      st.unlocks[id] = Date.now();
      var item = ((st.shop && st.shop.items) || []).filter(function (row) { return row.id === id; })[0];
      var span = Number(minutes || (item && item.minutes) || 0);
      if (item && span > 0) {
        var grants = (item.grants && item.grants.length) ? item.grants : (item.mechanic ? [item.mechanic] : ['use']);
        attachRent(item.name || id, grants, span);
      }
      return item ? (item.name + ' is unlocked.') : 'Unlocked.';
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
      return placeShared({ kind: 'model', title: name || 'model', file: name || 'model' });
    },
    placeShared: function (card) { return placeShared(card); },
    paintTexture: function (name, image) {
      if (!st || !image) return;
      st.sprites.forEach(function (s) {
        if (!s.media) return;
        if (s.file === name || s.name === name) s.media.image = image;
      });
    },
    applyPlan: function (plan) {
      if (!st) return 'The space is not open.';
      if (!st.gate.create) return denied();
      if (!plan) return '';
      if (plan.intent === 'game') {
        st.wall = /\bminecraft\b/i.test(plan.title || plan.prompt || '') ? 'minecraft' : 'game';
        if (plan.title) st.scene = plan.title;
      }
      if (plan.sky === 'blue' || /\bblue\b/i.test(plan.sky || '')) st.sky = '#3d8fd4';
      if (plan.sky === 'night' || plan.sky === 'dark') { st.sky = '#141c22'; st.wall = 'night'; }
      if (plan.clouds) st.clouds = true;
      var notes = [];
      function put(list) {
        (list || []).forEach(function (card) {
          var line = placeShared(card);
          if (line) notes.push(line);
        });
      }
      put(plan.models);
      put(plan.sounds);
      put(plan.textures);
      if (!notes.length && plan.intent === 'game' && plan.title && !/^minecraft$/i.test(plan.title) && !plan.sky && !plan.clouds) {
        placePhrase(plan.title, 1);
        notes.push(placedLine(plan.title, 1));
      }
      var head = (plan.title || 'This room') + ' uses Addressables, glTFast, MoonSharp, and UPM.';
      if (plan.animation) head += ' Animation ' + plan.animation + '.';
      if (plan.mechanics) head += ' ' + plan.mechanics + '.';
      return head + (notes.length ? ' ' + notes.join(' ') : '');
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
