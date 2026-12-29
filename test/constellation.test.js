import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';

function loadSky() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../landing/explorer/constellation.js', import.meta.url), 'utf8'), context);
  return context.window.DaiConstellation;
}

const ADDR = 'dai3d459b3bc9c48a6695cae6b2ea4bc8f454bf00da';

test('an address is forty symbol choices after dai', () => {
  const sky = loadSky();
  const slots = sky.nibbles(ADDR);
  assert.equal(slots.length, 40);
  assert.ok(slots.every(n => n >= 0 && n <= 15));
  assert.equal(sky.nibbles('dai' + '0'.repeat(39)), null);
  assert.equal(sky.nibbles('not-an-address'), null);
});

test('the constellation joins forty particles in address order', () => {
  const sky = loadSky();
  const slots = sky.nibbles(ADDR);
  const pts = sky.points(ADDR);
  assert.equal(pts.length, 40);
  assert.equal(pts[0].value, 3);
  assert.ok(pts.every((p, i) => p.value === slots[i]));
  assert.ok(pts.every(p => Number.isFinite(p.x) && Number.isFinite(p.y) && p.value >= 0 && p.value <= 15));
  assert.deepEqual(sky.points(ADDR), pts);
  assert.notDeepEqual(pts, sky.points('dai' + 'a'.repeat(40)));
  const field = sky.particles(ADDR);
  assert.ok(field.length > 40);
  assert.ok(field.every(p => p.value >= 0 && p.value <= 15 && Number.isFinite(p.x)));
});

test('every segment of one address is the same palette color', () => {
  const sky = loadSky();
  const color = sky.edgeColor(ADDR, 0, 0);
  assert.equal(sky.palette.length, 10);
  assert.ok(sky.palette.includes(color));
  assert.equal(sky.edgeColor(ADDR, 2_000_000_000, 1), color);
  assert.equal(sky.edgeColor(ADDR, 0, 7), color);
  assert.equal(sky.edgeColor(ADDR, 0, 39), color);
});

test('previous and next step one address and stop at the ends', () => {
  const sky = loadSky();
  const addrs = [0, 1, 2].map(i => 'dai' + i.toString(16).repeat(40).slice(0, 40));
  const seen = [];
  sky.setListener(state => seen.push(state.index));
  sky.setRows(addrs.map(address => ({ address, balance: 0 })));
  assert.equal(sky.selected().address, addrs[0]);
  assert.equal(sky.step(1).address, addrs[1]);
  assert.equal(sky.step(1).address, addrs[2]);
  assert.equal(sky.step(1).address, addrs[2]);
  assert.equal(sky.step(-1).address, addrs[1]);
  assert.equal(sky.step(-1).address, addrs[0]);
  assert.equal(sky.step(-1).address, addrs[0]);
  assert.deepEqual(seen, [-1, 0, 1, 2, 2, 1, 0, 0]);
  assert.equal(sky.start.toString().includes('wheel'), false);
  assert.equal(sky.stop.toString().includes('wheel'), false);
});

test('stepping to an address puts that constellation on the center of the screen', () => {
  const sky = loadSky();
  const addrs = [0, 1, 2].map(i => 'dai' + i.toString(16).repeat(40).slice(0, 40));
  sky.setRows(addrs.map(address => ({ address, balance: 1 })));
  function centered() {
    const cam = sky.camera();
    const at = sky.screenOf(cam.x, cam.y, 1280, 720, 2);
    assert.ok(Math.abs(at.x - at.cx) < 0.01, 'x ' + at.x + ' vs ' + at.cx);
    assert.ok(Math.abs(at.y - at.cy) < 0.01, 'y ' + at.y + ' vs ' + at.cy);
    return cam;
  }
  const first = centered();
  sky.step(1);
  const second = centered();
  assert.notEqual(second.x, first.x);
  assert.notEqual(second.y, first.y);
  sky.step(1);
  centered();
});

test('draw puts the focused address on the canvas center', () => {
  const sky = loadSky();
  const addrs = [0, 1].map(i => 'dai' + i.toString(16).repeat(40).slice(0, 40));
  sky.setRows(addrs.map(address => ({ address, balance: 1 })));
  const calls = [];
  const canvas = {
    width: 0,
    height: 0,
    getContext() {
      return new Proxy({
        setTransform: (...args) => calls.push(args),
        fillRect() {}, beginPath() {}, arc() {}, fill() {}, stroke() {},
        moveTo() {}, lineTo() {}, fillText() {},
      }, {
        get(obj, prop) { return prop in obj ? obj[prop] : () => {}; },
        set() { return true; },
      });
    },
    getBoundingClientRect() { return { width: 1280, height: 720, left: 0, top: 0 }; },
  };
  sky.mount(canvas);
  sky.redraw();
  const camera = calls.find(args => args[0] !== 1);
  assert.ok(camera, 'camera transform');
  const cam = sky.camera();
  const scale = camera[0];
  const screenX = scale * cam.x + camera[4];
  const screenY = scale * cam.y + camera[5];
  assert.ok(Math.abs(screenX - canvas.width / 2) < 0.01, 'x ' + screenX);
  assert.ok(Math.abs(screenY - canvas.height / 2) < 0.01, 'y ' + screenY);
  sky.step(1);
  calls.length = 0;
  sky.redraw();
  const next = calls.find(args => args[0] !== 1);
  const moved = sky.camera();
  assert.ok(Math.abs(next[0] * moved.x + next[4] - canvas.width / 2) < 0.01);
  assert.ok(Math.abs(next[0] * moved.y + next[5] - canvas.height / 2) < 0.01);
});

test('zoom frames from one constellation to seven, and only those on screen are built', () => {
  const sky = loadSky();
  const frame = sky.frame();
  assert.equal(frame.min, 1);
  assert.equal(frame.max, 7);
  assert.equal(frame.count, 7);
  const addrs = Array.from({ length: 30 }, (_, i) => (
    'dai' + (i + 1).toString(16).padStart(40, '0')
  ));
  sky.setRows(addrs.map(address => ({ address, balance: 1 })));
  const wide = sky.warm(1000, 800);
  assert.ok(wide.constellations >= 3 && wide.constellations <= 7, 'wide ' + wide.constellations);
  assert.equal(wide.built, wide.constellations);
  assert.ok(wide.built < 30);
  assert.equal(sky.zoomBy(100), 1);
  assert.equal(sky.frame().count, 1);
  const close = sky.warm(1000, 800);
  assert.equal(close.constellations, 1);
  assert.equal(close.built, 1);
  assert.equal(sky.zoomBy(0.001), 7);
  assert.equal(sky.frame().count, 7);
});

test('a dai address shortens to the first three symbols and the last four', () => {
  const sky = loadSky();
  assert.equal(sky.shortAddress('dai9c6d42a6445ee775de7496c22bb591e3f7f3a46c'), 'dai9c6...a46c');
  sky.rememberAlias(ADDR, 'bob.eth');
  assert.equal(sky.labelText(ADDR), '✓ bob.eth');
  assert.equal(sky.labelText('dai9c6d42a6445ee775de7496c22bb591e3f7f3a46c'), 'dai9c6...a46c');
});
