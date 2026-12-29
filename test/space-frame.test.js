import { test } from 'vitest';
import vm from 'node:vm';
import fs from 'node:fs';
import assert from 'node:assert/strict';

test('space frame: forward is +x, right is -z, and that right is on the right of the view', () => {
  const store = {};
  const context = {
    window: {},
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../landing/explorer/space.js', import.meta.url), 'utf8'), context);
  const result = context.window.DaiSpace.selfTest();
  assert.equal(result.forward, true);
  assert.equal(result.right, true);
  assert.equal(result.ahead, true);
  assert.equal(result.rightOnRight, true);
  assert.ok(result.x > 3);
  assert.ok(result.z < 2.5);
  assert.equal(result.lookedUp, true);
  assert.equal(result.skyGrows, true);
  assert.equal(result.players, 2);
});

test('a build sentence places whatever was named', () => {
  const store = {};
  const context = {
    window: {},
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../landing/explorer/space.js', import.meta.url), 'utf8'), context);
  const space = context.window.DaiSpace;
  space.selfTest();
  assert.equal(space.interpret('hello'), null);
  assert.match(space.interpret('add a car'), /car/i);
  const car = space.sketchFor('car');
  assert.equal(car.wheels, true);
  assert.ok(car.parts.some((part) => part.shape === 'ellipse'));
  assert.match(space.interpret('add a red car'), /red car/i);
  assert.equal(space.sketchFor('red car').parts[0].color, '#dc2626');
  assert.match(space.interpret('add a piano'), /piano/i);
  const piano = space.sketchFor('piano');
  assert.equal(piano.label, 'piano');
  assert.ok(piano.parts.length >= 3);
  assert.equal(piano.wheels, undefined);
  assert.match(space.interpret('add a tree'), /tree/i);
  assert.ok(space.sketchFor('tree').parts.some((part) => part.shape === 'ellipse'));
  const game = space.interpret('Make it 3D atomaders game');
  assert.match(game, /Atomaders/);
  assert.equal(space.sceneName(), 'Atomaders');
  assert.equal(space.sketchFor('atomaders').label, 'atomaders');
  assert.match(space.interpret('remove the car'), /Removed the car/);
  assert.equal(space.sketchFor('car'), null);
  const shared = space.placeShared({
    kind: 'model',
    file: 'dragon.glb',
    title: 'dragon',
    parameters: { scale: 2, animation: 'fly', tint: '#dc2626' },
  });
  assert.match(shared, /dragon\.glb/);
  assert.match(shared, /fly/);
  const dragon = space.sketchFor('dragon');
  assert.equal(dragon.animation, 'fly');
  assert.equal(dragon.parts[0].color, '#dc2626');
  assert.ok(dragon.tall >= 1.2);
  assert.ok(space.props().includes('model:dragon'));
  const built = space.applyPlan({
    title: 'Atomaders',
    intent: 'game',
    animation: 'play',
    mechanics: 'play',
    models: [{ kind: 'model', file: 'atomaders.glb', title: 'atomaders', parameters: {} }],
    sounds: [{ kind: 'sound', file: 'atomaders.wav', title: 'theme', parameters: { loop: true } }],
    textures: [],
  });
  assert.equal(space.sceneName(), 'Atomaders');
  assert.match(built, /Addressables/);
  assert.match(built, /glTFast/);
  assert.match(built, /atomaders\.glb/);
  assert.ok(space.props().includes('sound:theme'));
  space.setGate({ move: true, take: true, create: false, owner: false });
  const before = space.props().length;
  assert.match(space.interpret('add a house'), /Visitors cannot create/);
  assert.equal(space.props().length, before);
});

function loadSpace() {
  const store = {};
  const context = {
    window: {},
    localStorage: {
      getItem: (k) => (k in store ? store[k] : null),
      setItem: (k, v) => { store[k] = String(v); },
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    performance: { now: () => 0 },
    document: { getElementById: () => null, activeElement: null },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(new URL('../landing/explorer/space.js', import.meta.url), 'utf8'), context);
  const space = context.window.DaiSpace;
  space.selfTest();
  return space;
}

test('a minecraft sentence builds a room with a blue sky and clouds', () => {
  const space = loadSpace();
  const line = space.interpret('build a minecraft game. make sky blue with clouds');
  assert.match(line, /Minecraft/);
  assert.match(line, /sky/i);
  assert.equal(space.sceneName(), 'Minecraft');
  assert.equal(space.sky(), '#3d8fd4');
  assert.equal(space.clouds(), true);
  assert.equal(space.sketchFor('minecraft'), null);
  assert.ok(space.sketchFor('tree'));
  assert.ok(space.sketchFor('grass block'));
});

test('make the sky blue changes the sky and does not place a sprite named blue', () => {
  const space = loadSpace();
  const before = space.props().length;
  const line = space.interpret('make the sky blue with clouds');
  assert.match(line, /sky/i);
  assert.equal(space.sky(), '#3d8fd4');
  assert.equal(space.clouds(), true);
  assert.equal(space.props().length, before);
  assert.match(space.interpret('add a tree and make the sky blue'), /tree/i);
  assert.ok(space.sketchFor('tree'));
  assert.equal(space.sketchFor('blue'), null);
});

test('a more realistic tree restyles the one that is already there', () => {
  const space = loadSpace();
  space.interpret('add a tree');
  const first = space.sketchFor('tree');
  assert.ok(first.parts.some((part) => part.shape === 'ellipse'));
  const line = space.interpret('make a tree look more realistic');
  assert.match(line, /realistic/i);
  assert.equal(space.props().filter((name) => name.endsWith(':tree')).length, 1);
  assert.ok(space.sketchFor('tree').parts.length > first.parts.length);
  assert.match(space.interpret('make a house look more realistic'), /no house/i);
});

test('a tree asked for only the owner is hidden from a visitor', () => {
  const space = loadSpace();
  space.setGate({ move: true, talk: true, create: true, take: true, owner: true });
  const line = space.interpret('add a tree that is visible only to me (only owner)');
  assert.match(line, /Only you can see it/);
  assert.ok(space.props().includes('thing:tree'));
  assert.ok(space.seen().includes('thing:tree'));
  space.setGate({ move: true, talk: true, create: true, take: true, owner: false });
  assert.equal(space.seen().includes('thing:tree'), false);
  assert.ok(space.props().includes('thing:tree'));
});

test('adjectives resize the thing that is already there', () => {
  const space = loadSpace();
  space.interpret('add a tree');
  const before = space.sketchFor('tree').tall;
  assert.match(space.interpret('make the tree bigger'), /bigger/i);
  assert.equal(space.props().filter((name) => name.endsWith(':tree')).length, 1);
  assert.ok(space.sketchFor('tree').tall > before);
  const large = space.sketchFor('tree').tall;
  assert.match(space.interpret('make the tree smaller'), /smaller/i);
  assert.ok(space.sketchFor('tree').tall < large);
  assert.match(space.interpret('make the castle bigger'), /no castle/i);
});

test('a rental attaches to the named object', () => {
  const space = loadSpace();
  space.interpret('add a dragon');
  space.interpret('add a horse');
  const fly = space.interpret('rent the dragon to fly for 10 minutes');
  assert.match(fly, /dragon/i);
  assert.match(fly, /fly/i);
  const ride = space.interpret('rent the horse to ride for 5 minutes');
  assert.match(ride, /horse/i);
  const rents = space.rentals();
  assert.equal(rents.length, 2);
  assert.equal(rents[0].object, 'dragon');
  assert.ok(rents[0].grants.includes('fly'));
  assert.equal(rents[1].object, 'horse');
  assert.ok(rents[1].grants.includes('ride'));
  assert.match(space.interpret('fly the dragon'), /fly the dragon/i);
  const saved = space.exportState();
  assert.ok(saved.flyUntil > Date.now());
  assert.equal(saved.sprites.find((sprite) => sprite.name === 'tree'), undefined);
  const dragon = saved.sprites.find((sprite) => sprite.name === 'dragon');
  assert.ok(dragon.rent.grants.includes('fly'));
  assert.equal(saved.sprites.find((sprite) => sprite.name === 'tree' && sprite.audience === 'owner'), undefined);
});

test('owner visibility is a modifier on the sprite', () => {
  const space = loadSpace();
  space.setGate({ move: true, talk: true, create: true, take: true, owner: true });
  space.interpret('add a car that is visible only to me');
  const car = space.exportState().sprites.find((sprite) => sprite.name === 'car');
  assert.equal(car.modifiers.audience, 'owner');
  assert.equal(car.audience, 'owner');
});

test('reasoned operations build terrain, mechanics, and elements', () => {
  const space = loadSpace();
  const line = space.applyOps([
    { op: 'terrain', sky: 'blue', clouds: true, theme: 'game' },
    { op: 'layout', scene: 'Platformer' },
    { op: 'mechanics', text: 'jump between platforms' },
    { op: 'add', name: 'hero', count: 1, modifiers: { audience: 'all', scale: 1.6, style: '', adjectives: ['bigger'] } },
    { op: 'add', name: 'coin', count: 3, modifiers: { audience: 'all', scale: 1, style: '', adjectives: [] } },
  ]);
  assert.match(line, /hero/i);
  assert.equal(space.sceneName(), 'Platformer');
  assert.equal(space.sky(), '#3d8fd4');
  assert.equal(space.clouds(), true);
  assert.equal(space.mechanics(), 'jump between platforms');
  assert.ok(space.props().includes('thing:hero'));
  assert.equal(space.props().filter((name) => name.endsWith(':coin')).length, 3);
  assert.ok(space.sketchFor('hero').tall > space.sketchFor('coin').tall);
});

test('a forest is trees, bushes, grass, and birds', () => {
  const space = loadSpace();
  const line = space.interpret('add a forest');
  assert.match(line, /forest/i);
  const names = space.props().join(' ');
  assert.match(names, /tree/);
  assert.match(names, /bush/);
  assert.match(names, /grass/);
  assert.match(names, /bird/);
});

test('default controls use letter and digit keys that exist on macOS and Windows', () => {
  const space = loadSpace();
  const mapped = (event) => JSON.parse(JSON.stringify(space.controlFor(event)));
  assert.deepEqual(mapped({ code: 'KeyW' }), { hold: 'ArrowUp' });
  assert.deepEqual(mapped({ code: 'KeyR' }), { hold: 'PitchUp' });
  assert.deepEqual(mapped({ code: 'KeyF' }), { hold: 'PitchDown' });
  assert.deepEqual(mapped({ code: 'Space' }), { act: 'jump' });
  assert.deepEqual(mapped({ code: 'KeyC' }), { act: 'sit' });
  assert.deepEqual(mapped({ code: 'KeyX' }), { act: 'lay' });
  assert.deepEqual(mapped({ code: 'KeyT' }), { act: 'take' });
  assert.deepEqual(mapped({ code: 'Digit1' }), { act: 'left' });
  assert.deepEqual(mapped({ code: 'Digit2' }), { act: 'right' });
  assert.deepEqual(mapped({ code: 'KeyI' }), { act: 'pack' });
  assert.deepEqual(mapped({ code: 'KeyP' }), { act: 'chest' });
  assert.equal(space.controlFor({ code: 'KeyW', metaKey: true }), null);
  assert.equal(space.controlFor({ code: 'KeyP', ctrlKey: true }), null);
  assert.equal(space.controlFor({ code: 'KeyC', altKey: true }), null);
});

test('each address keeps its own room', () => {
  const space = loadSpace();
  const a = 'dai' + 'a'.repeat(40);
  const b = 'dai' + 'b'.repeat(40);
  space.keep(a);
  space.importState(null, a);
  space.interpret('add a tree');
  assert.ok(space.sketchFor('tree'));
  space.keep(b);
  space.importState(null, b);
  assert.equal(space.sketchFor('tree'), null);
  space.keep(a);
  space.importState(null, a);
  assert.ok(space.sketchFor('tree'));
});
