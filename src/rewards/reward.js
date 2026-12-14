/**
 * DAI Miner Network - Native Reward / Coinbase Model
 *
 * Goal: Make DAI tokens feel "produced" in blocks, similar to Bitcoin coinbase.
 * This is a simplified model for the current JS simulation.
 */

export class RewardOutput {
  constructor({
    id,                    // Unique output id (e.g., `${blockHeight}:${index}`)
    amount,                // Amount in smallest DAI units
    owner,                 // Wallet or work proof identifier that can claim this
    maturityHeight = 0,    // Block height after which this can be spent (like BTC coinbase)
    workProofHash = null,  // Hash of the useful work that earned this reward
  }) {
    this.id = id;
    this.amount = amount;
    this.owner = owner;
    this.maturityHeight = maturityHeight;
    this.workProofHash = workProofHash;
    this.createdAtHeight = null; // set when block is produced
  }
}

export class CoinbaseReward {
  constructor({
    blockHeight,
    proposerReward = 0,    // Reward to the node that proposed the block
    workerRewards = [],    // Array of RewardOutput for nodes that did useful work
    totalNewSupply = 0,    // Total newly minted in this block
  }) {
    this.blockHeight = blockHeight;
    this.proposerReward = proposerReward;
    this.workerRewards = workerRewards;
    this.totalNewSupply = totalNewSupply;
  }

  /**
   * Create reward outputs that will be included in the block.
   * This is where the token is "produced".
   */
  generateOutputs() {
    const outputs = [];

    if (this.proposerReward > 0) {
      outputs.push(new RewardOutput({
        id: `${this.blockHeight}:proposer`,
        amount: this.proposerReward,
        owner: 'block-proposer',
        maturityHeight: this.blockHeight + 100, // 100 block maturity like BTC
      }));
    }

    this.workerRewards.forEach((worker, index) => {
      outputs.push(new RewardOutput({
        id: `${this.blockHeight}:worker:${index}`,
        amount: worker.amount,
        owner: worker.workerId,
        maturityHeight: this.blockHeight + 50,
        workProofHash: worker.workProofHash,
      }));
    });

    return outputs;
  }
}

/**
 * Block subsidy: 1 DAI only when the paid DAI job fees in that block
 * add up to at least 1 DAI. AI work that paid less mints nothing.
 * Internally represented as micro-DAI (1 DAI = 1_000_000_000 μDAI) so that
 * integer splits don't floor to zero when dividing fractions of 1.
 *
 * At one block per 5 seconds the chain produces 17,280 blocks/day.
 * 17,280 DAI/day if every block's paid DAI fees are at least 1 DAI.
 * 864 DAI/day if every block is empty (each empty block mints KEEPALIVE_UDAI,
 * 0.05 DAI). A block with AI work and less than 1 DAI of paid fees mints
 * nothing. Do not scale these amounts because blocks are 12 times more frequent.
 *
 * Protection: Only high-quality work (validated via validateResultWork)
 * should be allowed to contribute to or benefit from block rewards.
 */
export const DAI_DECIMALS = 1_000_000_000; // 1 DAI = 1e9 micro-DAI
export const BLOCK_REWARD_DAI = 1; // human-readable display value
export const BLOCK_REWARD_UDAI = BLOCK_REWARD_DAI * DAI_DECIMALS; // 1_000_000_000 μDAI

/** Public skill deploy / proposal fee (escrowed for network code audit). */
export const SKILL_PROPOSE_FEE_DAI = 1;
export const SKILL_PROPOSE_FEE_UDAI = SKILL_PROPOSE_FEE_DAI * DAI_DECIMALS;

// ── Reward model v2 ──────────────────────────────────────────────────────────
// The network's product is AI compute, so the block subsidy should flow to the
// nodes that completed jobs — weighted by the compute they delivered — not to
// whoever won the PoW race. Below constants are CONSENSUS-CRITICAL: they must be
// identical on every node (imported by both the proposer and coinbase-validator).
// Do NOT make them per-node config — divergence forks the chain.

/** Proposer keeps this fraction (for PoW + assembling the block); the rest is
 *  split among AI workers by delivered compute. */
export const PROPOSER_CUT = 0.10;

/** A block with no real AI work mints only this small keepalive (not a full DAI),
 *  so emission tracks demand. 17,280 empty blocks/day × 0.05 DAI = 864 DAI/day.
 *  Do not scale this because the block interval is 5 seconds. */
export const KEEPALIVE_UDAI = Math.floor(0.05 * DAI_DECIMALS);

/**
 * Metered token weight copied onto the job result (`tokens`). The proposer and
 * every validator read this same field. It is the weight against MAX_BLOCK_AI_TOKENS.
 * Signal counts are not a weight.
 */
export function workTokens(result) {
  const n = Math.floor(Number(result?.tokens));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Sum of DAI-denominated settled job fees on the work in this block.
 * A non-DAI settlement does not count. Missing fees count as zero.
 */
export function paidDaiFeesUdai(workSubmissions = []) {
  let sum = 0;
  for (const work of workSubmissions) {
    const currency = work?.currency || 'DAI';
    if (currency !== 'DAI') continue;
    const fee = Math.floor(Number(work.settledFee ?? work.daiFee));
    if (Number.isFinite(fee) && fee > 0) sum += fee;
  }
  return sum;
}

/**
 * @param validWorkSubmissions  Array of { nodeId|minerWallet, proofHash|requestId, tokens }
 *                              `tokens` is the result's metered token count.
 * @param blockHeight           Block height stored on the coinbase object.
 * @param activePeers           Array of { wallet } to share the keepalive reward with
 *                              when there is no compute work (proposer excluded).
 */
export function calculateBlockRewards(validWorkSubmissions = [], blockHeight = 0, activePeers = []) {
  // Pay AI workers by delivered tokens, with a small proposer cut.
  // The 1 DAI subsidy is minted only when this block's paid DAI job fees
  // are at least 1 DAI. Cheaper work is still in the block, and it mints nothing.
  if (validWorkSubmissions.length > 0) {
    if (paidDaiFeesUdai(validWorkSubmissions) < BLOCK_REWARD_UDAI) {
      return new CoinbaseReward({ blockHeight, proposerReward: 0, workerRewards: [], totalNewSupply: 0 });
    }
    const totalNewSupply = BLOCK_REWARD_UDAI;
    let proposerReward   = Math.floor(totalNewSupply * PROPOSER_CUT);
    const workerPool     = totalNewSupply - proposerReward;

    const weights = validWorkSubmissions.map(w => {
      const t = Math.floor(Number(w.tokens));
      return Number.isFinite(t) && t > 0 ? t : 0;
    });
    let weightSum = weights.reduce((a, b) => a + b, 0);
    if (weightSum === 0) {
      for (let i = 0; i < weights.length; i++) weights[i] = 1;
      weightSum = weights.length;
    }

    let distributed = 0;
    const workerRewards = validWorkSubmissions.map((work, i) => {
      const amount = Math.floor((workerPool * weights[i]) / weightSum);
      distributed += amount;
      return {
        workerId:      work.nodeId || work.minerWallet,
        amount,
        workProofHash: work.proofHash || work.requestId || `work-${i}`,
      };
    });
    // Floor-division dust goes to the proposer so Σ === totalNewSupply exactly.
    proposerReward += workerPool - distributed;

    return new CoinbaseReward({ blockHeight, proposerReward, workerRewards, totalNewSupply });
  }

  // No real work → mint only a small keepalive (emission tracks demand).
  const totalNewSupply = KEEPALIVE_UDAI;
  if (activePeers.length > 0) {
    let proposerReward = Math.floor(totalNewSupply * PROPOSER_CUT);
    const pool = totalNewSupply - proposerReward;
    const perPeer = Math.floor(pool / activePeers.length);
    const workerRewards = activePeers.map(peer => ({
      workerId:      peer.wallet,
      amount:        perPeer,
      workProofHash: `keepalive:${blockHeight}:${peer.wallet}`,
    }));
    proposerReward += pool - perPeer * activePeers.length; // dust to proposer
    return new CoinbaseReward({ blockHeight, proposerReward, workerRewards, totalNewSupply });
  }
  return new CoinbaseReward({ blockHeight, proposerReward: totalNewSupply, workerRewards: [], totalNewSupply });
}
