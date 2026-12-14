/**
 * New genesis block rules: 5-second spacing, transfer cap, AI token and fee caps.
 */
import crypto from 'crypto';
import { describe, it, expect } from 'vitest';
import { DAIBlock } from '../src/core/block.js';
import { blockHashInput, blockHashOf } from '../src/consensus/block-hash.js';
import { validateBlockExtended } from '../src/consensus/block-validator.js';
import { getNextDifficulty, MIN_BLOCK_SPACING_MS, TARGET_BLOCK_TIME_MS } from '../src/consensus/pow.js';
import {
  MAX_TRANSFERS_PER_BLOCK,
  MAX_BLOCK_AI_TOKENS,
  MAX_BLOCK_AI_FEE_UDAI,
  MAX_JOB_RESULT_BYTES,
  MAX_JOB_RESULTS_SECTION_BYTES,
  packJobResults,
  packTransfers,
  sectionBytes,
} from '../src/consensus/block-caps.js';
import { calculateBlockRewards, KEEPALIVE_UDAI, workTokens } from '../src/rewards/reward.js';
import { Wallet } from '../src/wallet/wallet.js';
import { ScanResult } from '../src/core/scanRequest.js';
import { createGenesisBlock, defaultMigrationSnapshot, EXPECTED_GENESIS_HASH } from '../src/consensus/genesis.js';

function parentBlock() {
  const parent = new DAIBlock({
    height: 0,
    previousHash: '0'.repeat(64),
    timestamp: Date.now() - 60_000,
    minerWallet: 'bootnode-genesis',
    difficulty: 3,
    jobResults: [],
    transactions: [],
    stateTransitions: [],
  });
  parent.blockHash = parent.getHashSync();
  return parent;
}

function child(parent, overrides = {}) {
  const difficulty = getNextDifficulty([parent]);
  const block = new DAIBlock({
    height: 1,
    previousHash: parent.blockHash,
    timestamp: parent.timestamp + MIN_BLOCK_SPACING_MS,
    minerWallet: 'daiProposer',
    difficulty,
    jobResults: [],
    transactions: [],
    stateTransitions: [],
    coinbaseReward: calculateBlockRewards([], 1, []),
    ...overrides,
  });
  return block;
}

function check(block, parent, extra = {}) {
  return validateBlockExtended(block, { parent, chainPrefix: [parent], skipPoW: true, ...extra });
}

function signAsMiner(block, wallet) {
  block.minerWallet = wallet.address;
  block.sign(wallet);
}

describe('block spacing and empty blocks', () => {
  it('uses a 5 second target and spacing constant', () => {
    expect(MIN_BLOCK_SPACING_MS).toBe(5_000);
    expect(TARGET_BLOCK_TIME_MS).toBe(5_000);
  });

  it('rejects a block 4 seconds after its parent', () => {
    const parent = parentBlock();
    const block = child(parent, { timestamp: parent.timestamp + 4_000 });
    const result = check(block, parent);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/5000/);
  });

  it('accepts an empty block 5 seconds after its parent and mints the keepalive', async () => {
    const parent = parentBlock();
    const block = child(parent);
    const wallet = Wallet.generate();
    signAsMiner(block, wallet);
    const result = check(block, parent);
    expect(result.valid).toBe(true);
    expect(block.coinbaseReward.totalNewSupply).toBe(KEEPALIVE_UDAI);
    expect(block.jobResults).toEqual([]);
    expect(block.transactions).toEqual([]);
  });
});

describe('transfer cap', () => {
  function tx(i) {
    return { from: 'a', to: 'b', amount: 1, fee: 1, nonce: i, timestamp: 1, memo: '' };
  }

  it('rejects 4097 transfers and accepts 4096 small ones', () => {
    const parent = parentBlock();
    const wallet = Wallet.generate();
    const tooMany = child(parent, { transactions: Array.from({ length: MAX_TRANSFERS_PER_BLOCK + 1 }, (_, i) => tx(i)) });
    signAsMiner(tooMany, wallet);
    expect(check(tooMany, parent).valid).toBe(false);
    expect(check(tooMany, parent).reason).toMatch(/transfer count/);

    const exact = child(parent, { transactions: Array.from({ length: MAX_TRANSFERS_PER_BLOCK }, (_, i) => tx(i)) });
    signAsMiner(exact, wallet);
    expect(check(exact, parent).valid).toBe(true);
  });

  it('stops at the count cap and keeps the caller fee order', () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({ from: 'a', to: 'b', amount: 1, fee: 5000 - i, nonce: i }));
    const packed = packTransfers(many);
    expect(packed).toHaveLength(MAX_TRANSFERS_PER_BLOCK);
    expect(packed[0].fee).toBe(5000);
  });
});

function job(fields) {
  const sr = new ScanResult({
    requestId: fields.requestId,
    address: 'compute-job',
    verdict: 'COMPUTE_RESULT',
    confidence: 1,
    reasoning: fields.reasoning || 'ok',
    minerWallet: fields.minerWallet || 'w',
    methodsHash: 'mh',
    profile: { ok: true },
    isValidWork: true,
  });
  sr.tokens = fields.tokens || 0;
  sr.settledFee = fields.settledFee || 0;
  if (fields.currency) sr.currency = fields.currency;
  return sr;
}

function workBlock(parent, results) {
  const subs = results.map(r => ({
    nodeId: r.minerWallet,
    requestId: r.requestId,
    proofHash: r.getResultHash(),
    tokens: workTokens(r),
    settledFee: Math.floor(Number(r.settledFee)) || 0,
    currency: r.currency || 'DAI',
  }));
  return child(parent, {
    jobResults: results,
    coinbaseReward: calculateBlockRewards(subs, 1, []),
  });
}

describe('AI section caps', () => {
  it('accepts a token sum of 1e9 and rejects one more token', () => {
    const parent = parentBlock();
    const wallet = Wallet.generate();
    const ok = workBlock(parent, [job({ requestId: 'a', tokens: MAX_BLOCK_AI_TOKENS })]);
    signAsMiner(ok, wallet);
    expect(check(ok, parent).valid).toBe(true);

    const over = workBlock(parent, [
      job({ requestId: 'a', tokens: MAX_BLOCK_AI_TOKENS }),
      job({ requestId: 'b', minerWallet: 'w2', tokens: 1 }),
    ]);
    signAsMiner(over, wallet);
    const overCheck = check(over, parent);
    expect(overCheck.valid).toBe(false);
    expect(overCheck.reason).toMatch(/token/);
  });

  it('accepts a DAI fee sum of 1 DAI and rejects one μDAI over', () => {
    const parent = parentBlock();
    const wallet = Wallet.generate();
    const ok = workBlock(parent, [job({ requestId: 'a', tokens: 1, settledFee: MAX_BLOCK_AI_FEE_UDAI })]);
    signAsMiner(ok, wallet);
    expect(check(ok, parent).valid).toBe(true);

    const over = workBlock(parent, [
      job({ requestId: 'a', tokens: 1, settledFee: MAX_BLOCK_AI_FEE_UDAI }),
      job({ requestId: 'b', minerWallet: 'w2', tokens: 1, settledFee: 1 }),
    ]);
    signAsMiner(over, wallet);
    const overCheck = check(over, parent);
    expect(overCheck.valid).toBe(false);
    expect(overCheck.reason).toMatch(/fee cap/);
  });

  it('counts a stablecoin job toward tokens and not toward the DAI fee sum', () => {
    const parent = parentBlock();
    const wallet = Wallet.generate();
    const block = workBlock(parent, [
      job({ requestId: 'dai', minerWallet: 'a', tokens: 10, settledFee: MAX_BLOCK_AI_FEE_UDAI }),
      job({ requestId: 'stable', minerWallet: 'b', tokens: 25, settledFee: MAX_BLOCK_AI_FEE_UDAI * 50, currency: 'aiUSD' }),
    ]);
    signAsMiner(block, wallet);
    expect(check(block, parent).valid).toBe(true);

    const tokenOver = workBlock(parent, [
      job({ requestId: 'dai', minerWallet: 'a', tokens: MAX_BLOCK_AI_TOKENS - 1, settledFee: 1 }),
      job({ requestId: 'stable', minerWallet: 'b', tokens: 2, settledFee: 1, currency: 'aiUSD' }),
    ]);
    signAsMiner(tokenOver, wallet);
    expect(check(tokenOver, parent).reason).toMatch(/token/);
  });

  it('rejects a result larger than 64 KiB and a section larger than 8 MiB', () => {
    const parent = parentBlock();
    const wallet = Wallet.generate();
    const huge = workBlock(parent, [job({ requestId: 'big', tokens: 1, reasoning: 'x'.repeat(MAX_JOB_RESULT_BYTES) })]);
    signAsMiner(huge, wallet);
    expect(check(huge, parent).reason).toMatch(/64 KiB/);

    const reasoning = 'y'.repeat(60_000);
    const one = job({ requestId: 's0', tokens: 1, reasoning });
    expect(sectionBytes(one)).toBeLessThanOrEqual(MAX_JOB_RESULT_BYTES);
    const count = Math.ceil((MAX_JOB_RESULTS_SECTION_BYTES + 1) / sectionBytes(one));
    const results = Array.from({ length: count }, (_, i) => job({
      requestId: `s${i}`,
      minerWallet: `w${i}`,
      tokens: 1,
      reasoning,
    }));
    expect(sectionBytes(results)).toBeGreaterThan(MAX_JOB_RESULTS_SECTION_BYTES);
    const wide = workBlock(parent, results);
    signAsMiner(wide, wallet);
    expect(check(wide, parent).reason).toMatch(/8 MiB/);
  });
});

describe('scanResults is not a block field', () => {
  it('fails the hash check when a block still contains scanResults', () => {
    const parent = parentBlock();
    const block = child(parent, { scanResults: [{ requestId: 'legacy' }] });
    expect(blockHashInput(block)).not.toContain('scanResults');
    expect(blockHashInput(block)).toContain('jobResults');
    const legacyPreimage = blockHashInput(block).replace(
      '"jobResults":[]',
      '"scanResults":[{"requestId":"legacy"}]',
    );
    const legacyHash = crypto.createHash('sha256').update(legacyPreimage).digest('hex');
    expect(blockHashOf(block)).not.toBe(legacyHash);
    const result = check(block, parent);
    expect(result.valid).toBe(false);
    expect(result.reason).toMatch(/scanResults/);
  });
});

describe('proposer packing', () => {
  it('round-robins by worker so one address does not fill the section first', () => {
    const results = [
      { requestId: 'a2', minerWallet: 'aaa', tokens: 1 },
      { requestId: 'a1', minerWallet: 'aaa', tokens: 1 },
      { requestId: 'b1', minerWallet: 'bbb', tokens: 1 },
    ];
    const packed = packJobResults(results);
    expect(packed.map(r => r.requestId)).toEqual(['a1', 'b1', 'a2']);
  });

  it('stops before the result that would cross the token cap', () => {
    const packed = packJobResults([
      { requestId: 'a', minerWallet: 'a', tokens: MAX_BLOCK_AI_TOKENS },
      { requestId: 'b', minerWallet: 'b', tokens: 1 },
    ]);
    expect(packed.map(r => r.requestId)).toEqual(['a']);
  });
});

describe('new genesis', () => {
  it('mints the bundled snapshot under the pinned hash', () => {
    const { genesis, migration } = createGenesisBlock({
      snapshot: defaultMigrationSnapshot(),
      difficulty: 3,
    });
    expect(EXPECTED_GENESIS_HASH).toBe(genesis.getHashSync());
    expect(migration).toBe(true);
    expect(genesis.jobResults).toEqual([]);
    expect(genesis.scanResults).toBeUndefined();
    expect(genesis.genesisAllocations.length).toBeGreaterThan(0);
  });
});
