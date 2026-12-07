// Per-currency price per AI token, in RAW units of that currency. DAI: 1 μDAI
// per token (unchanged, μDAI is the floor unit — a separate economy from the
// stables). Stablecoin rates are FIXED per currency, never derived from DAI.
//
// Anchor: USD_PER_1M_TOKENS ($0.05 per million AI tokens paid to miners),
// converted at each currency's fx rate:
//   raw/token = 0.05 × fxPerUSD × 100(raw per unit) ÷ 1e6
// e.g. aiETB (Br 128/$): 1M tokens = 640 raw = Br 6.40 ≈ $0.05. Rates for the
// soft/parallel-market currencies (aiVES, aiIRR, aiSDG, aiCUP) track the street
// rate, not the official peg, and drift fast — re-check before launch. Node
// operators can override any entry with config.gasPrices = { aiETB: <n>, ... }.
// NOT consensus: the accepting miner enforces its own floor; settlement pays
// whatever was escrowed in exactly the currency paid.
import { ASSETS, STABLE_TICKERS } from '../assets.js';

export const USD_PER_1M_TOKENS = 0.05;
// SUPERSEDED for quoting a job's fee: src/jobs/gas-price.js prices tokens off
// the live P2P book (forex second) and reports pairs nobody makes a market in,
// rather than answering from a shipped table. This map remains as the static
// reference used by budget/output-cap maths and by tests.
//
// Derived from ASSETS[t].fxPerUSD rather than hand-listed. The table used to be
// 14 literals kept in step with assets.js by hand; at 153 currencies that is a
// drift bug waiting to happen, and the formula below is exactly what the old
// literals encoded (verified against every one of them before this changed).
export const GAS_PRICES = {
  DAI: 1,          // μDAI / token — its own economy, not derived from fx
  ...Object.fromEntries(
    STABLE_TICKERS.map(t => [t, USD_PER_1M_TOKENS * ASSETS[t].fxPerUSD * 100 / 1e6]),
  ),
};

/** Effective per-token gas price for a currency, honouring config.gasPrices overrides. */
export function gasPriceFor(currency = 'DAI', config = {}) {
  const cur = (!currency || currency === 'DAI') ? 'DAI' : currency;
  const o = config && config.gasPrices;
  if (o && typeof o[cur] === 'number' && o[cur] > 0) return o[cur];
  return GAS_PRICES[cur] ?? GAS_PRICES.DAI;
}

/** Minimum acceptable fee for a token count in a currency (floors at 1 raw unit). */
export function feeFor(tokens, currency = 'DAI', config = {}) {
  return Math.max(1, Math.ceil(Math.max(0, tokens) * gasPriceFor(currency, config)));
}

export const GAS = {
  BASE_TOKENS:         400,
  TOKENS_PER_SIGNAL:    60,
  TOKENS_PER_CHAIN:    120,
  OUTPUT_TOKENS:       350,
  OUTPUT_CAP:         2048,       // default ceiling on reserved output tokens for a chat estimate
  DEFAULT_GAS_PRICE:   1,          // μDAI per AI compute token (1 DAI = 1e9 tokens).
                                   // μDAI is the smallest unit, so this is the price floor.
  TIMEOUT_RESERVE_PCT: 0.05,      // 5% of maxBudget kept on timeout

  // Hard ceilings on how far a big budget can stretch the OUTPUT length. Spare
  // uDAI buys more output tokens (see outputTokenCap) — but only up to here.
  // Two reasons it must be bounded, not "budget ÷ price" unbounded:
  //   1. Context window: total tokens (prompt + output) can't exceed the model's
  //      per-slot window (ctx_size / parallel). Overshooting truncates or corrupts.
  //   2. Quality: small instruct models (qwen3-0.6b..8b) stay coherent for a
  //      bounded reply and then degrade into repetition/rambling if pushed to
  //      keep generating. Past OUTPUT_HARD_MAX a longer cap buys worse output,
  //      not more value — so extra budget becomes queue priority only.
  // Full loaded ctx_size from the hardware row, not the per-slot share.
  // The loader overwrites this. Per-slot context is ctx_size / parallel.
  CONTEXT_TOKENS:     8192,
  CONTEXT_MARGIN:      256,       // headroom so we never brush the ctx limit
  OUTPUT_HARD_MAX:    4096,       // quality ceiling on generated output tokens
};

// Slots that share the loaded window. 1 until the hardware row is applied.
let _loadedParallel = 1;

export function detectChainCount(address) {
  if (!address) return 2;
  if (/^0x[0-9a-fA-F]{40}$/.test(address)) return 1;
  if (/^(1|3)[a-km-zA-HJ-NP-Z1-9]{24,33}$|^bc1[a-z0-9]{6,87}$/.test(address)) return 1;
  if (/^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(address)) return 1;
  if (/^(EQ|UQ)[A-Za-z0-9+/=_-]{46}$/.test(address)) return 1;
  return 2; // unknown — assume EVM + Solana
}

export function estimateTokens(activeSignalCount, address) {
  const chains = detectChainCount(address);
  return GAS.BASE_TOKENS
    + activeSignalCount * GAS.TOKENS_PER_SIGNAL
    + chains            * GAS.TOKENS_PER_CHAIN
    + GAS.OUTPUT_TOKENS;
}

export function estimateFee(activeSignalCount, address, gasPrice = GAS.DEFAULT_GAS_PRICE) {
  return estimateTokens(activeSignalCount, address) * gasPrice;
}

// Freeform-chat / public-compute estimate. Unlike estimateTokens() (a heuristic
// tuned for verdict/scan jobs), this is the eth_estimateGas analog for chat: the
// prompt tokens actually measured, plus the output the caller reserved (capped).
// The result × gasPrice is the minimum budget a requester must escrow up front.
export function estimateChatTokens(promptTokens, maxOutputTokens, cap = GAS.OUTPUT_CAP) {
  const prompt = Math.max(0, Math.round(promptTokens || 0));
  const out    = Math.min(Math.max(0, Math.round(maxOutputTokens || 0)), cap);
  return prompt + out;
}

// No-refund policy: the escrowed bid IS the fee, so maxBudget doubles as the hard
// compute allowance. Given the tokens already spent on the prompt, this is how many
// OUTPUT tokens the job is still allowed to generate before it hits its budget.
// Generation must stop at this count (see qvac hardTokenCap) — there is no refund
// path and no over-charge path, so a job can never consume more than it paid for.
//
// Spare uDAI stretches this cap, but it is bounded by the context window and a
// quality ceiling (GAS.OUTPUT_HARD_MAX): beyond that a longer cap only degrades
// the reply, so extra budget buys queue priority, not more tokens. The requester
// still pays the full bid (no refund) — this only bounds generation length.
/**
 * The loaded context window and how many slots share it.
 * `n` is the model's ctx_size. `parallel` is the hardware row's slot count.
 */
export function setLoadedContextTokens(n, parallel) {
  const v = Math.floor(Number(n));
  if (v > 0) GAS.CONTEXT_TOKENS = v;
  if (parallel != null && parallel !== '') {
    const p = Math.floor(Number(parallel));
    if (p > 0) _loadedParallel = p;
  }
}

/** Hardware-row slot count. At least 1. */
export function loadedParallel() {
  return Math.max(1, _loadedParallel);
}

/**
 * Per-slot context a request is allowed to name.
 * Parallel slots share one window, so each slot is ctx_size / parallel.
 */
export function loadedSlotContextTokens() {
  return Math.floor(GAS.CONTEXT_TOKENS / loadedParallel());
}

/** Positive integer maxOutputTokens / max_tokens, or null when the caller omitted it. */
export function readMaxOutputTokens(job) {
  const raw = job?.maxOutputTokens ?? job?.max_tokens ?? job?.payload?.maxOutputTokens ?? job?.payload?.max_tokens;
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > GAS.OUTPUT_HARD_MAX) return { invalid: true };
  return n;
}

/**
 * How many output tokens a paid generation may emit.
 * An omitted maxOutputTokens stops at 512. The stop is the minimum of that
 * request, the budget cap, and the room left in the loaded context.
 */
export function jobOutputLimit({ maxOutputTokens = null, maxBudget = 0, gasPrice = GAS.DEFAULT_GAS_PRICE, promptTokens = 0 } = {}) {
  const requested = (Number.isInteger(maxOutputTokens) && maxOutputTokens > 0) ? maxOutputTokens : 512;
  const prompt = Math.max(0, Math.round(promptTokens || 0));
  const room = Math.max(0, loadedSlotContextTokens() - GAS.CONTEXT_MARGIN - prompt);
  const budgetCap = (maxBudget > 0) ? outputTokenCap(maxBudget, gasPrice, prompt) : room;
  return Math.max(0, Math.min(requested, budgetCap, room, GAS.OUTPUT_HARD_MAX));
}

/**
 * contextTokens above the loaded per-slot context is rejected.
 * Returns null when the field is absent or acceptable.
 */
export function contextTokensError(requested, loaded = loadedSlotContextTokens()) {
  if (requested == null || requested === '') return null;
  const ct = Number(requested);
  if (!Number.isInteger(ct) || ct < 1) {
    return { status: 400, code: 'invalid_field', error: 'contextTokens must be a positive integer', contextTokens: loaded };
  }
  if (ct > loaded) {
    return {
      status: 400,
      code: 'CONTEXT_TOO_LARGE',
      error: `contextTokens ${ct} exceeds the loaded context of ${loaded}`,
      contextTokens: loaded,
    };
  }
  return null;
}

export function outputTokenCap(maxBudget, gasPrice = GAS.DEFAULT_GAS_PRICE, promptTokens = 0) {
  const prompt = Math.max(0, Math.round(promptTokens));
  // gasPrice may be fractional (stablecoin raw units per token) — guard against
  // zero/negative only; flooring fractional prices to 1 would understate the cap.
  const price = (typeof gasPrice === 'number' && gasPrice > 0) ? gasPrice : GAS.DEFAULT_GAS_PRICE;
  const budgetTokens = Math.floor(maxBudget / price) - prompt;
  const contextTokens = loadedSlotContextTokens() - GAS.CONTEXT_MARGIN - prompt;
  return Math.max(0, Math.min(budgetTokens, contextTokens, GAS.OUTPUT_HARD_MAX));
}

// Metered settlement. maxBudget is the requester's signed bid and a hard ceiling —
// generation is capped at outputTokenCap(maxBudget), so cost can't exceed it in
// practice — but the fee actually charged is the ACTUAL token cost, not the whole
// bid. Overpaying buys queue priority (see the fee-race in job-board.js) AND gets
// refunded once the real cost is known: harder jobs (more tokens, e.g. a cascade
// that ran several tools) cost more; a trivial reply on a generous budget refunds
// the difference. `underfunded` flags the (should-be-impossible) case where cost
// still exceeded the bid.
export function settleFee(actualTokens, gasPrice, maxBudget) {
  const cost = Math.max(0, Math.round(actualTokens * gasPrice)); // tokens actually consumed
  const fee = Math.min(cost, maxBudget);
  return { fee, refund: Math.max(0, maxBudget - fee), cost, underfunded: cost > maxBudget };
}

// Phase 2 cascade fan-out payout split — called whenever the coordinator's
// cascade had any contributions to split (see _cascadeFanOutActive in
// miner-node.js, always on since the v0.4.41 genesis fork).
//
// Splits a job's already-metered `fee` across every peer that computed part
// of the cascade, proportional to the tokens each one actually used, and
// keeps the rest for the coordinator (whose own wallet is expected to be one
// of the `contributions` entries if it ran any task locally). Rounds down
// per contributor — any remainder from rounding simply stays with the
// coordinator rather than being lost or double-paid.
//
// `contributions`: [{ address, tokensUsed }, ...] — one entry per distinct
// contributor, already merged/deduped by the caller.
// Returns { minerFee, payouts } where `payouts` is [{ address, amount }, ...]
// for every contributor OTHER than `coordinatorAddress` with a nonzero share
// (empty array if there's nothing to split, e.g. the coordinator did it all).
export function splitContributions(fee, contributions, coordinatorAddress) {
  const list = Array.isArray(contributions) ? contributions : [];
  const total = list.reduce((s, c) => s + (c?.tokensUsed || 0), 0);
  if (!(fee > 0) || !(total > 0) || list.length < 2) return { minerFee: fee, payouts: [] };

  const payouts = list
    .filter(c => c?.address && c.address !== coordinatorAddress && c.tokensUsed > 0)
    .map(c => ({ address: c.address, amount: Math.floor(fee * c.tokensUsed / total) }))
    .filter(c => c.amount > 0);

  const minerFee = fee - payouts.reduce((s, c) => s + c.amount, 0);
  return { minerFee, payouts };
}

export function timeoutFee(maxBudget, pct = GAS.TIMEOUT_RESERVE_PCT) {
  const reservation = maxBudget * pct;
  return { reservation, refund: maxBudget - reservation };
}
