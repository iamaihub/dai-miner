import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { addDataset, fileContentType, setDatasetEnabled } from '../src/datasets/local-dataset.js';
import { handleSpaceHttp } from '../src/space/space-http.js';
import {
  applyReason,
  buildPlan,
  readParameters,
  searchShared,
  wantsModel,
} from '../src/space/scene-plan.js';
import { unityStatus } from '../src/space/unity-build.js';

const dirs = [];

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dai-scene-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function call(server, method, reqPath, body) {
  const { port } = server.address();
  const payload = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = raw ? JSON.parse(raw) : null; } catch { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

describe('shared files become a scene plan', () => {
  it('keeps scale, animation, and tint, and drops unknown keys', () => {
    expect(readParameters({
      scale: '2',
      animation: 'fly',
      loop: true,
      volume: 0.4,
      tint: '#22C55E',
      mechanics: 'the dragon patrols',
      lua: 'os.execute("rm")',
    })).toEqual({
      scale: 2,
      animation: 'fly',
      loop: true,
      volume: 0.4,
      tint: '#22c55e',
      mechanics: 'the dragon patrols',
    });
    expect(fileContentType('dragon.glb')).toBe('model/gltf-binary');
    expect(fileContentType('roar.mp3')).toBe('audio/mpeg');
    expect(fileContentType('bark.png')).toBe('image/png');
  });

  it('matches dragon.glb and leaves a text file out', () => {
    const rows = [
      { id: 'dragon', title: 'Dragon', file: 'dragon.glb', description: 'a model', parameters: { scale: 2, animation: 'fly' } },
      { id: 'notes', title: 'Notes', file: 'notes.txt' },
      { id: 'theme', title: 'Theme', file: 'theme.mp3' },
    ];
    const hits = searchShared(rows, 'add dragon');
    expect(hits.map(hit => hit.file)).toEqual(['dragon.glb']);
    expect(hits[0].kind).toBe('model');
    expect(hits[0].loader).toBe('gltfast');
    expect(hits[0].parameters.scale).toBe(2);
    expect(hits[0].parameters.animation).toBe('fly');
  });

  it('builds an atomaders game from UPM, shared files, and the Unity scene', () => {
    const unity = unityStatus();
    expect(unity.packages).toEqual([
      'com.unity.addressables',
      'com.unity.cloud.gltfast',
      'com.moonsharp.interpreter',
    ]);
    expect(unity.upm).toContain('com.unity.addressables');
    expect(unity.upm).toContain('com.unity.cloud.gltfast');
    expect(unity.upm).toContain('com.moonsharp.interpreter');
    expect(unity.scene).toBe('Assets/Scenes/Space.unity');
    const files = [
      { id: 'hero', title: 'Atomaders', file: 'atomaders.fbx', parameters: { scale: 1.5 } },
      { id: 'song', title: 'Atomaders theme', file: 'atomaders.ogg', parameters: { loop: true, volume: 0.5 } },
      { id: 'skin', title: 'Atomaders', file: 'atomaders.jpg' },
      { id: 'other', title: 'Dragon', file: 'dragon.glb' },
    ];
    const plan = buildPlan({ prompt: 'Build an atomaders game', files, unity });
    expect(plan.preview).toBe(true);
    expect(plan.intent).toBe('game');
    expect(plan.title).toBe('Atomaders');
    expect(plan.scene).toBe('Assets/Scenes/Space.unity');
    expect(plan.models.map(item => item.file)).toEqual(['atomaders.fbx']);
    expect(plan.models[0].loader).toBe('fbx');
    expect(plan.models[0].parameters.scale).toBe(1.5);
    expect(plan.sounds.map(item => item.file)).toEqual(['atomaders.ogg']);
    expect(plan.textures.map(item => item.file)).toEqual(['atomaders.jpg']);
    expect(plan.packages).toContain('com.moonsharp.interpreter');
    expect(wantsModel(plan)).toBe(true);
    const reasoned = applyReason(plan, 'Sure. {"scene":"Ridge","model":"atomaders.fbx","animation":"glide","mechanics":"the hero patrols"}');
    expect(reasoned.title).toBe('Ridge');
    expect(reasoned.animation).toBe('glide');
    expect(reasoned.mechanics).toBe('the hero patrols');
    expect(reasoned.models[0].file).toBe('atomaders.fbx');
    expect(applyReason(plan, 'not json').animation).toBe(plan.animation);
    const room = fs.readFileSync(new URL('../unity/DaiSpace/Assets/Scripts/SpaceRoom.cs', import.meta.url), 'utf8');
    expect(room).toContain('ApplyPlan');
    expect(room).toContain('GltfImport');
    expect(room).toContain('Addressables');
    expect(room).toContain('MoonSharp');
    expect(room).toContain('UnityWebRequestMultimedia');
    expect(room).toContain('UnityWebRequestTexture');
    const bridge = fs.readFileSync(new URL('../unity/DaiSpace/Assets/Plugins/WebGL/DaiSpace.jslib', import.meta.url), 'utf8');
    expect(bridge).toContain('dai-space-plan');
  });

  it('treats a minecraft sky sentence as a scene, not a clouds animation', () => {
    const plan = buildPlan({
      prompt: 'build a minecraft game. make sky blue with clouds',
      files: [],
      unity: unityStatus(),
    });
    expect(plan.title).toBe('Minecraft');
    expect(plan.sky).toBe('blue');
    expect(plan.clouds).toBe(true);
    expect(plan.models).toEqual([]);
    expect(plan.animation).not.toBe('clouds');
    const reasoned = applyReason(plan, '{"scene":"Minecraft","animation":"clouds","mechanics":"sky blue"}');
    expect(reasoned.title).toBe('Minecraft');
    expect(reasoned.animation).toBe(plan.animation);
    expect(reasoned.mechanics).toBe(plan.mechanics);
    expect(reasoned.lines.join('\n')).toMatch(/Sky blue/);
    expect(reasoned.lines.join('\n')).toMatch(/Clouds/);
  });

  it('searches this node and a peer, then asks the model before placing', async () => {
    const root = tempRoot();
    const file = path.join(root, 'dragon.glb');
    fs.writeFileSync(file, Buffer.from('glTF-dragon'));
    const added = await addDataset(root, {
      path: file,
      title: 'Dragon',
      description: 'Alice shared this',
      sensitivity: 'public',
      id: 'dragon',
      parameters: { scale: 2, animation: 'fly', mechanics: 'fly', lua: 'print(1)' },
    });
    expect(added.parameters).toEqual({ scale: 2, animation: 'fly', mechanics: 'fly' });
    setDatasetEnabled(root, 'dragon', true);

    const peer = await listen((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/datasets') {
        res.end(JSON.stringify({
          datasets: [
            { id: 'roar', title: 'Roar', file: 'roar.wav', sensitivity: 'public', parameters: { loop: true, volume: 0.2 } },
            { id: 'page', title: 'Page', file: 'page.md', sensitivity: 'public' },
          ],
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });

    const space = await listen((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const handled = handleSpaceHttp(req, res, url, {
        root,
        isLocal: true,
        peers: async () => [`http://127.0.0.1:${peer.address().port}`],
        complete: async () => '{"scene":"Ridge","model":"dragon.glb","animation":"glide","mechanics":"the dragon patrols"}',
      });
      if (!handled) {
        res.statusCode = 404;
        res.end('no');
      }
    });

    try {
      const found = await call(space, 'GET', '/api/space/media?q=dragon');
      expect(found.status).toBe(200);
      expect(found.json.matches.map(item => item.file)).toEqual(['dragon.glb']);
      const planned = await call(space, 'POST', '/api/space/plan', { prompt: 'add dragon' });
      expect(planned.status).toBe(200);
      const plan = planned.json.plan;
      expect(plan.preview).toBe(true);
      expect(plan.reasoned).toBe(true);
      expect(plan.title).toBe('Ridge');
      expect(plan.animation).toBe('glide');
      expect(plan.mechanics).toBe('the dragon patrols');
      expect(plan.models[0].file).toBe('dragon.glb');
      expect(plan.models[0].parameters.scale).toBe(2);
      expect(plan.sounds.map(item => item.file)).toEqual([]);
      expect(plan.upm).toContain('com.unity.addressables');
    } finally {
      space.close();
      peer.close();
    }
  });
});
