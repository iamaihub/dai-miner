/**
 * Consensus caps for what a block may carry.
 *
 * Imported by the proposer and the validator. These are not per-node config.
 * A block that exceeds a cap is invalid. The proposer stops before the item
 * that would cross a cap. It does not wait for a block to fill.
 *
 * At one block per 5 seconds the chain produces 17,280 blocks/day.
 */

export const MAX_TRANSFERS_PER_BLOCK = 4096;
export const MAX_TRANSFER_SECTION_BYTES = 8 * 1024 * 1024;

/** Sum of metered `tokens` on jobResults. 1e9 tokens is the 1 DAI block at 1 μDAI/token. */
export const MAX_BLOCK_AI_TOKENS = 1_000_000_000;
/** Sum of DAI-denominated settled fees in one block. 1 DAI = 1e9 μDAI. */
export const MAX_BLOCK_AI_FEE_UDAI = 1_000_000_000;
export const MAX_JOB_RESULTS_SECTION_BYTES = 8 * 1024 * 1024;
export const MAX_JOB_RESULT_BYTES = 64 * 1024;

export function sectionBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function settlementsByJobId(blocksOrTransitions) {
  const map = new Map();
  const list = Array.isArray(blocksOrTransitions) ? blocksOrTransitions : [];
  for (const item of list) {
    const transitions = Array.isArray(item?.stateTransitions) ? item.stateTransitions : (item?.type ? [item] : []);
    for (const t of transitions) {
      if (t?.type === 'job-settled' && t.jobId) map.set(t.jobId, t);
    }
  }
  return map;
}

function positiveInt(n) {
  const v = Math.floor(Number(n));
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Meter used for the token cap, the DAI fee cap, and coinbase weight.
 * A settlement in this block or an earlier one wins over the result's copy.
 * Stablecoin settlements add tokens and do not add their raw units to the DAI fee sum.
 */
export function readJobMeter(result, settlement = null) {
  const tokens = positiveInt(settlement ? settlement.actualTokens : result?.tokens);
  const fee = positiveInt(settlement ? settlement.actualFee : result?.settledFee);
  const currency = (settlement && settlement.currency) || result?.currency || 'DAI';
  return {
    tokens,
    fee,
    currency,
    daiFee: currency === 'DAI' ? fee : 0,
  };
}

/** Copy the metered tokens (and the settled fee) onto the result the block will carry. */
export function stampJobResultMeter(result, settlement = null) {
  if (!result || typeof result !== 'object') return result;
  const source = settlement || {
    actualTokens: result.tokens ?? result.tokensUsed ?? result.profile?.tokensUsed ?? 0,
    actualFee: result.settledFee ?? 0,
    currency: result.currency || 'DAI',
  };
  const meter = readJobMeter(result, source);
  result.tokens = meter.tokens;
  result.settledFee = meter.fee;
  if (meter.currency && meter.currency !== 'DAI') result.currency = meter.currency;
  else delete result.currency;
  return result;
}

/** Proposer policy: addresses sorted, then requestId, then one result from each address. */
export function orderJobResultsRoundRobin(results) {
  const groups = new Map();
  for (const r of results || []) {
    const addr = String(r?.minerWallet || '');
    if (!groups.has(addr)) groups.set(addr, []);
    groups.get(addr).push(r);
  }
  const addrs = [...groups.keys()].sort();
  for (const addr of addrs) {
    groups.get(addr).sort((a, b) => String(a?.requestId || '').localeCompare(String(b?.requestId || '')));
  }
  const ordered = [];
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (const addr of addrs) {
      const queue = groups.get(addr);
      if (queue.length) {
        ordered.push(queue.shift());
        progressed = true;
      }
    }
  }
  return ordered;
}

/**
 * Pack job results until the next one would cross the token sum, the DAI fee
 * sum, or the section byte cap. A single result over 64 KiB can never be
 * valid, so it is skipped instead of stalling every later result.
 */
export function packJobResults(results, settlements = []) {
  const byId = settlementsByJobId(settlements);
  const packed = [];
  let tokens = 0;
  let daiFee = 0;
  for (const result of orderJobResultsRoundRobin(results)) {
    const settlement = byId.get(result.requestId) || null;
    stampJobResultMeter(result, settlement);
    if (sectionBytes(result) > MAX_JOB_RESULT_BYTES) continue;
    const meter = readJobMeter(result, settlement);
    if (tokens + meter.tokens > MAX_BLOCK_AI_TOKENS) break;
    if (daiFee + meter.daiFee > MAX_BLOCK_AI_FEE_UDAI) break;
    const next = packed.concat([result]);
    if (sectionBytes(next) > MAX_JOB_RESULTS_SECTION_BYTES) break;
    packed.push(result);
    tokens += meter.tokens;
    daiFee += meter.daiFee;
  }
  return packed;
}

/** Highest fee first. The caller orders; this stops at the count or the byte cap. */
export function packTransfers(txs) {
  const packed = [];
  for (const tx of txs || []) {
    if (packed.length >= MAX_TRANSFERS_PER_BLOCK) break;
    const json = typeof tx?.toJSON === 'function' ? tx.toJSON() : tx;
    const next = packed.concat([json]);
    if (sectionBytes(next) > MAX_TRANSFER_SECTION_BYTES) break;
    packed.push(json);
  }
  return packed;
}

export function blockCarriesRetiredResults(block) {
  return !!block && (block.scanResults !== undefined || block.skillResults !== undefined);
}

export function validateBlockLimits(block, priorBlocks = []) {
  if (!block) return { valid: false, reason: 'invalid block' };
  if (blockCarriesRetiredResults(block)) {
    return { valid: false, reason: 'hash rejects scanResults' };
  }

  const txs = block.transactions || [];
  if (!Array.isArray(txs)) return { valid: false, reason: 'transactions must be an array' };
  if (txs.length > MAX_TRANSFERS_PER_BLOCK) {
    return { valid: false, reason: 'transfer count cap exceeded' };
  }
  if (sectionBytes(txs) > MAX_TRANSFER_SECTION_BYTES) {
    return { valid: false, reason: 'transfer section exceeds 8 MiB' };
  }

  const results = block.jobResults || [];
  if (!Array.isArray(results)) return { valid: false, reason: 'jobResults must be an array' };
  const settled = settlementsByJobId([...(priorBlocks || []), block]);
  let tokens = 0;
  let daiFee = 0;
  for (const result of results) {
    if (sectionBytes(result) > MAX_JOB_RESULT_BYTES) {
      return { valid: false, reason: 'job result exceeds 64 KiB' };
    }
    const settlement = settled.get(result?.requestId) || null;
    if (settlement) {
      const expected = readJobMeter(result, settlement).tokens;
      const got = readJobMeter(result, null).tokens;
      if (got !== expected) {
        return { valid: false, reason: 'job result tokens do not match settlement' };
      }
    }
    const meter = readJobMeter(result, settlement);
    tokens += meter.tokens;
    daiFee += meter.daiFee;
  }
  if (tokens > MAX_BLOCK_AI_TOKENS) {
    return { valid: false, reason: 'AI token cap exceeded' };
  }
  if (daiFee > MAX_BLOCK_AI_FEE_UDAI) {
    return { valid: false, reason: 'AI fee cap exceeded' };
  }
  if (sectionBytes(results) > MAX_JOB_RESULTS_SECTION_BYTES) {
    return { valid: false, reason: 'jobResults section exceeds 8 MiB' };
  }
  return { valid: true };
}
