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
