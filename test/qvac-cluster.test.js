/**
 * Multi-device model pooling (QVAC SDK 0.21+ clustered inference over RPC).
 *
 * buildClusterModelConfig is the one piece of this that's pure — it just
 * shapes already-discovered peers into the modelConfig fields loadModel
 * expects, mirroring @qvac/sdk's own example. Everything else
 * (startRpcServer/discoverRpcServers/getRpcDeviceMap) needs the native addon,
 * same as loadModel/completion elsewhere in this file, so it isn't unit tested.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
const require = createRequire(import.meta.url);
const { buildClusterModelConfig, configureCluster, clusterView, llmHardwareNumbers, modelConfigForLoad } = require('../src/checker/utils/qvac-models.js');

function inferenceFile(rel) {
  const sdkDir = path.dirname(require.resolve('@qvac/sdk/package'));
  const candidates = [
    path.join(sdkDir, 'node_modules/@qvac/inference', rel),
    path.join(sdkDir, '../../inference', rel),
    path.join(path.dirname(sdkDir), 'inference', rel),
  ];
  const hit = candidates.find(p => fs.existsSync(p));
  if (!hit) throw new Error(`@qvac/inference schema not found: ${rel}`);
  return pathToFileURL(hit).href;
}

const schemaUrl = inferenceFile('dist/schemas/llamacpp-config.js');

describe('buildClusterModelConfig', () => {
  it('builds an equal-weight layer-split config for N peers', () => {
    const cfg = buildClusterModelConfig(
      ['10.0.0.2:50052', '10.0.0.3:50052'],
      ['rpc0', 'rpc1'],
    );
    expect(cfg).toEqual({
      device: 'gpu',
      rpcServers: '10.0.0.2:50052,10.0.0.3:50052',
      devices: 'rpc0,rpc1',
      splitMode: 'layer',
      tensorSplit: '1,1',
    });
  });

  it('scales tensor-split to the peer count', () => {
    const cfg = buildClusterModelConfig(['a', 'b', 'c'], ['x', 'y', 'z']);
    expect(cfg.tensorSplit).toBe('1,1,1');
    expect(cfg.rpcServers).toBe('a,b,c');
  });

  it('returns null with no peers', () => {
    expect(buildClusterModelConfig([], [])).toBeNull();
    expect(buildClusterModelConfig(null, null)).toBeNull();
  });

  it('returns null when peers and device aliases are mismatched', () => {
    expect(buildClusterModelConfig(['a'], ['x', 'y'])).toBeNull();
    expect(buildClusterModelConfig(['a', 'b'], ['x'])).toBeNull();
  });
});

describe('llmHardwareNumbers', () => {
  it('turns the hardware-row strings into the numbers the SDK schema accepts', async () => {
    const { llmConfigBaseSchema } = await import(schemaUrl);
    const row = { device: 'gpu', gpu_layers: '99', ctx_size: '16384', parallel: '4' };
    const cfg = llmHardwareNumbers(row);
    expect(cfg).toEqual({ device: 'gpu', gpuLayers: 99, ctxSize: 16384, parallel: 4 });
    expect(llmConfigBaseSchema.safeParse({ verbosity: 0, ...cfg }).success).toBe(true);
    const legacy = llmConfigBaseSchema.safeParse({
      verbosity: 0,
      device: 'gpu',
      gpu_layers: 99,
      ctx_size: 16384,
      parallel: 4,
    });
    expect(legacy.success).toBe(false);
    const strings = llmConfigBaseSchema.safeParse({
      verbosity: 0,
      device: 'gpu',
      gpuLayers: '99',
      ctxSize: '16384',
      parallel: '4',
    });
    expect(strings.success).toBe(false);
    const paths = strings.error.issues.map((issue) => issue.path.join('.'));
    expect(paths).toEqual(expect.arrayContaining(['ctxSize', 'gpuLayers', 'parallel']));
  });

  it('keeps a CPU row with zero gpu layers and refuses parallel below 1', () => {
    expect(llmHardwareNumbers({
      device: 'cpu', gpu_layers: '0', ctx_size: '2048', parallel: '1',
    })).toEqual({ device: 'cpu', gpuLayers: 0, ctxSize: 2048, parallel: 1 });
    expect(llmHardwareNumbers({ parallel: '0', gpu_layers: 99, ctx_size: 4096 }).parallel).toBe(1);
    expect(llmHardwareNumbers({}).ctxSize).toBe(2048);
  });
});

describe('modelConfigForLoad', () => {
  it('does not send verbosity to whisper, which rejects that key', async () => {
    const whisperUrl = inferenceFile('dist/schemas/transcription-config.js');
    const { whisperConfigSchema } = await import(whisperUrl);
    const cfg = modelConfigForLoad('whispercpp-transcription', { verbosity: 0 });
    expect(cfg).toEqual({});
    expect(whisperConfigSchema.partial().strict().safeParse(cfg).success).toBe(true);
    expect(whisperConfigSchema.partial().strict().safeParse({ verbosity: 0 }).success).toBe(false);
  });

  it('keeps verbosity on the llama-family loads that accept it', () => {
    expect(modelConfigForLoad('llamacpp-embedding', { device: 'cpu' })).toEqual({ device: 'cpu', verbosity: 0 });
    expect(modelConfigForLoad('llm', {})).toEqual({ verbosity: 0 });
    expect(modelConfigForLoad('sdcpp-generation', { verbosity: 2 }).verbosity).toBe(2);
  });
});

describe('configureCluster', () => {
  it('keeps the topic a later model load will discover on', () => {
    const before = clusterView();
    configureCluster({
      topic: 'desk-phone-test',
      allowRemote: true,
      workerOnly: false,
      autoStart: true,
    });
    expect(clusterView()).toMatchObject({
      topic: 'desk-phone-test',
      allowRemote: true,
      workerOnly: false,
      autoStart: true,
      workerRunning: false,
    });
    configureCluster({
      topic: before.topic || '',
      allowRemote: before.allowRemote,
      workerOnly: before.workerOnly,
      autoStart: false,
    });
  });
});
