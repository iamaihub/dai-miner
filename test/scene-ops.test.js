import { describe, expect, it } from 'vitest';
import { parseSceneOps, sceneOpsPrompt } from '../src/space/scene-ops.js';
import { applySpacePrompt } from '../src/space/space-job.js';

describe('scene operations', () => {
  it('reads a game as terrain, mechanics, modifiers, and a rental', () => {
    const ops = parseSceneOps(JSON.stringify({
      terrain: { sky: 'blue', clouds: true, theme: 'minecraft' },
      layout: { scene: 'Minecraft' },
      mechanics: 'break and place blocks',
      add: [{ name: 'Tree', count: 2, modifiers: { scale: 1.6, adjectives: ['bigger'] } }],
      modify: [{ name: 'house', modifiers: { style: 'realistic', audience: 'owner' } }],
      remove: ['car'],
      rent: [{ object: 'Dragon', grants: ['fly', 'nope'], minutes: 10 }],
    }));
    expect(ops.map(op => op.op)).toEqual(['terrain', 'layout', 'mechanics', 'add', 'modify', 'remove', 'rent']);
    expect(ops[3]).toMatchObject({ name: 'tree', count: 2, modifiers: { scale: 1.6 } });
    expect(ops[4].modifiers).toMatchObject({ style: 'realistic', audience: 'owner' });
    expect(ops[6]).toMatchObject({ object: 'dragon', grants: ['fly'], minutes: 10 });
  });

  it('ignores the shared-file planner object and an empty template', () => {
    expect(parseSceneOps('{"scene":"Ridge","model":"dragon.glb","animation":"glide","mechanics":"the dragon patrols"}')).toBeNull();
    expect(parseSceneOps('{"terrain":{"sky":"","clouds":false,"theme":""},"add":[{"name":""}],"mechanics":""}')).toBeNull();
    expect(parseSceneOps('not json')).toBeNull();
  });

  it('asks the model to reason about the room instead of a fixed command', () => {
    const prompt = sceneOpsPrompt('build a platformer with a bigger hero', {
      scene: 'Space',
      sprites: [{ kind: 'thing', name: 'tree' }],
    });
    expect(prompt).toMatch(/platformer/);
    expect(prompt).toMatch(/bigger/);
    expect(prompt).toMatch(/tree/);
    expect(prompt).toMatch(/rent/);
  });

  it('applies model operations and falls back when there are none', () => {
    const reasoned = applySpacePrompt({ sprites: [] }, 'build a platformer', [
      { op: 'layout', scene: 'Platformer' },
      { op: 'mechanics', text: 'run and jump' },
      { op: 'add', name: 'hero', count: 1, modifiers: { audience: 'all', scale: 1, style: '', adjectives: [] } },
    ]);
    expect(reasoned.state.scene).toBe('Platformer');
    expect(reasoned.state.mechanics).toBe('run and jump');
    expect(reasoned.state.sprites.some(sprite => sprite.name === 'hero')).toBe(true);

    const local = applySpacePrompt({ sprites: [] }, 'add a tree');
    expect(local.state.sprites.some(sprite => sprite.name === 'tree')).toBe(true);
  });
});
