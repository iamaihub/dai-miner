/**
 * Vision loads need the mmproj beside the weights. These checks use a fake
 * SDK object and do not download anything.
 */
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { loadConfigFor, visionContextSize } = require('../src/checker/utils/qvac-models.js');

const PAIRS = [
  ['qwen3vl-2b', 'QWEN3VL_2B_MULTIMODAL_Q4_K', 'MMPROJ_QWEN3VL_2B_MULTIMODAL_Q4_K'],
  ['smolvlm2-500m', 'SMOLVLM2_500M_MULTIMODAL_Q8_0', 'MMPROJ_SMOLVLM2_500M_MULTIMODAL_Q8_0'],
  ['qwen3.5-2b-mm', 'QWEN3_5_2B_MULTIMODAL_Q4_K_M', 'MMPROJ_QWEN3_5_2B_MULTIMODAL_Q8_0'],
  ['qwen3.5-4b-mm', 'QWEN3_5_4B_MULTIMODAL_Q4_K_M', 'MMPROJ_QWEN3_5_4B_MULTIMODAL_Q8_0'],
  ['gemma4-2b-mm', 'GEMMA4_2B_MULTIMODAL_Q4_K_M', 'MMPROJ_GEMMA4_2B_MULTIMODAL_Q8_0'],
];

function fakeSdk() {
  const sdk = { QWEN3_1_7B_INST_Q4: { name: 'QWEN3_1_7B_INST_Q4' } };
  for (const [, constant, proj] of PAIRS) {
    sdk[constant] = { name: constant };
    sdk[proj] = { name: proj };
  }
  return sdk;
}

describe('vision projector load config', () => {
  it('sets projectionModelSrc for the small vision models and their constant names', () => {
    const sdk = fakeSdk();
    for (const [friendly, constant, proj] of PAIRS) {
      expect(loadConfigFor(friendly, sdk).projectionModelSrc, friendly).toEqual(sdk[proj]);
      expect(loadConfigFor(constant, sdk).projectionModelSrc, constant).toEqual(sdk[proj]);
    }
  });

  it('does not attach a projector to a text model or the huge multimodal ids', () => {
    const sdk = fakeSdk();
    for (const name of [
      'qwen3-1.7b', 'QWEN3_1_7B_INST_Q4',
      'qwen3-27b', 'QWEN3_6_27B_MULTIMODAL_Q4_K_XL',
      'qwen3-35b', 'QWEN3_6_35B_A3B_MULTIMODAL_Q4_K_M',
    ]) {
      expect(loadConfigFor(name, sdk).projectionModelSrc, name).toBeUndefined();
    }
  });

  it('omits projectionModelSrc when the SDK export is missing', () => {
    expect(() => loadConfigFor('qwen3vl-2b', {})).not.toThrow();
    expect(loadConfigFor('qwen3vl-2b', {})).toEqual({});
    expect(loadConfigFor('QWEN3VL_2B_MULTIMODAL_Q4_K', {
      QWEN3VL_2B_MULTIMODAL_Q4_K: { name: 'm' },
    }).projectionModelSrc).toBeUndefined();
  });

  it('floors a vision context at 8192 and leaves a text context on the hardware row', () => {
    expect(visionContextSize(2048, true)).toBe(8192);
    expect(visionContextSize(16384, true)).toBe(16384);
    expect(visionContextSize(2048, false)).toBe(2048);
  });
});
