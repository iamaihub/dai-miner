import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';

const ROOT = new URL('../unity/DaiSpace/', import.meta.url);

test('the space project lists Addressables, glTFast, and MoonSharp', () => {
  const manifest = fs.readFileSync(new URL('Packages/manifest.json', ROOT), 'utf8');
  assert.match(manifest, /com\.unity\.addressables/);
  assert.match(manifest, /com\.unity\.cloud\.gltfast/);
  assert.match(manifest, /com\.moonsharp\.interpreter/);
  const pkg = JSON.parse(fs.readFileSync(new URL('Packages/com.moonsharp.interpreter/package.json', ROOT), 'utf8'));
  assert.equal(pkg.name, 'com.moonsharp.interpreter');
  assert.ok(fs.existsSync(new URL('Packages/com.moonsharp.interpreter/Runtime/MoonSharp.Interpreter.dll', ROOT)));
});

test('the editor menu builds Android, iOS, and WebGL players', () => {
  const source = fs.readFileSync(new URL('Assets/Editor/BuildPlayers.cs', ROOT), 'utf8');
  assert.match(source, /DAI\/Build Android Player/);
  assert.match(source, /DAI\/Build iOS Player/);
  assert.match(source, /DAI\/Build WebGL Player/);
  const room = fs.readFileSync(new URL('Assets/Scripts/SpaceRoom.cs', ROOT), 'utf8');
  assert.match(room, /Addressables/);
  assert.match(room, /GltfImport/);
  assert.match(room, /MoonSharp/);
});
