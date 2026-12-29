#!/usr/bin/env node
/**
 * DAI Miner Node
 *
 * This is the main software that Bitcoin miners run on their companion hardware.
 *
 * Responsibilities:
 * - Sync the DAI chain
 * - Listen for ScanRequests broadcast on the network
 * - Use the EXISTING DAI software (checker + brain) to compute verdicts
 * - Race to deliver the first correct result → earn DAI
 * - Participate in block production (useful compute + PoW)
 */

import { ScanRequest, ScanResult } from './core/scanRequest.js';
import { DAIBlock } from './core/block.js';
import { JobQueue } from './jobs/job-queue.js';
import { computeBoardJobPaymentHash } from './jobs/board-payment.js';
import { RACE_REPLICAS, CLAIM_LEASE_MS } from './jobs/job-board.js';
import {
  slotCapFor,
  ReputationView,
  replayReputation,
  applyBlockReputation,
  scaleProposerReward,
  packJobFeedback,
  limitJobResultsByReputation,
  verifyFeedbackSignature,
  feedbackSignBytes,
  penaltyForStars,
  resolveFeedbackMiner,
  REPUTATION_FLOOR,
} from './consensus/reputation.js';
import { selectHardwareRow, readHardwareReport } from './compute/hardware-row.js';
import { prepareJob, isIdentitySkill, isIdentityScanJob, BadIdentityJob, withProgramId } from './jobs/job-kind.js';
import { unpaidModelCallRefusal } from './jobs/model-call-gate.js';
import { P2PGossip } from './network/p2p-gossip.js';
import { DAISwarm } from './network/swarm.js';
import { PairingRelay, PAIRING_LIMITS } from './network/pairing-relay.js';
import { validateResultWork } from './validation/result-validator.js';
import {
  calculateBlockRewards,
  workTokens,
  BLOCK_REWARD_DAI,
  DAI_DECIMALS,
  SKILL_PROPOSE_FEE_UDAI,
  SKILL_PROPOSE_FEE_DAI,
} from './rewards/reward.js';
import { computeChainWork, compareChains, getTipChainWork } from './consensus/chain-selection.js';
import { createGenesisBlock, defaultMigrationSnapshot, networkGenesisSnapshot, EXPECTED_GENESIS_HASH } from './consensus/genesis.js';
import { blockId, blocksOnTipPath, selectPeerBlockOnTip } from './consensus/chain-path.js';
import { TxIndex } from './consensus/tx-index.js';
import { mineBlockThreaded, getNextDifficulty, MIN_BLOCK_SPACING_MS } from './consensus/pow.js';
import { packJobResults, packTransfers, orderJobResultsRoundRobin } from './consensus/block-caps.js';
import {
  validateBlock,
  validateBlockExtended,
  validateBlockPowOnly,
  validateBlockChain,
  validateBootstrapChain,
  findParentBlock,
} from './consensus/block-validator.js';
import { replayChainLedger, replayChainLedgerAsync } from './consensus/tx-ledger.js';
import { isChannelTransition, channelTransitionKey, verifyChannelTransition, runSessionStep } from './jobs/channel.js';
import { runExec } from './jobs/exec-runner.js';
import { FINALITY_DEPTH, evaluateReorg, verifyCheckpoint, chainHonorsCheckpoint } from './consensus/finality.js';
import { p2pTransitionKey, makeP2PAuth, verifyGossipedP2PTransition, verifyP2PAuthBlob } from './p2p/transitions.js';
import { autoForwardPort } from './net/port-forward.js';
import { computeVerdictWithExistingDai } from './compute/dai-adapter.js';
import { getBrain, getBrainDataDir, getQvacModels } from './compute/adapters/real-dai.js';
import { createOpenAIHandler } from './api/openai-compat.js';
import { estimateJob, EstimateError } from './jobs/estimate.js';
import { DIRECT_SYSTEM_PROMPT, datasetJobSystemPrompt, knowledgeSkillSystemPrompt, skillJobSystemPrompt } from './jobs/prompts.js';
import { BrainSync } from './brain/brain-sync.js';
import { DAITransaction, TxMempool } from './core/transaction.js';
import { canonicalize, normalizeOpenapiInstruction } from './core/openapi-instruction.js';
import { BalanceJournal } from './storage/balance-journal.js';
import { IPFSSync } from './storage/ipfs-sync.js';
import { ensureKubo, kuboApiUrl, kuboGatewayUrl } from './storage/kubo-server.js';
import fs from 'fs';
import path from 'path';
import { execSync as _execSync } from 'child_process';
import { ChainStore } from './storage/chain-store.js';
import { AccountBook, accountsFromLedger, listAccounts } from './storage/account-book.js';
import { joinSpace } from './space/presence.js';
import { serveLanding } from './space/landing-static.js';
import { qrDataUrl, qrTextAllowed } from './space/share-code.js';
import { handleSpaceHttp } from './space/space-http.js';
import { serveUnity } from './space/unity-build.js';
import { WalletManager, Wallet } from './wallet/wallet.js';
import { RewardClaimStore } from './storage/reward-claim-store.js';
import { skillsManager } from './skills/manager.js';
import { SKILL_CONTEXT_MAX, SKILL_JOB_CONTEXT_MAX } from './skills/limits.js';
import { feeForLive } from './jobs/gas-price.js';
import { displayRates } from './rates/display-rates.js';
import { loadAllSkills, writeSkillFile } from './skills/loader.js';
import { estimateTokens, estimateChatTokens, outputTokenCap, settleFee, timeoutFee, gasPriceFor, splitContributions, GAS, setLoadedContextTokens, readMaxOutputTokens, jobOutputLimit, contextTokensError } from './jobs/gas-estimator.js';
import { ASSETS, STABLE_TICKERS, normalizeCurrency, isKnownAsset, decimalsOf, listAssets, fromRaw as assetFromRaw, formatAmount as assetFormatAmount } from './assets.js';
import { feedbackStore } from './jobs/feedback-store.js';

// Max length of a free-text feedback comment. Mirrored by the Electron and
// wallet star-rating dialogs — keep the three in sync.
export const FEEDBACK_COMMENT_MAX = 300;
import http from 'http';
import { resolveRpcConfig } from './rpc/resolver.js';
import crypto from 'crypto';
import os from 'os';
import { buildManifest, serveDataset, pullDataset } from './storage/dataset-sync.js';
import { OrderStore, QUOTE_CURRENCIES, ONCHAIN_ASSETS, isOnChainAsset, parsePair, quotePayoutAddress } from './p2p/order-store.js';
import { EscrowManager, ESCROW_ADDRESS } from './p2p/escrow.js';
import { ReferralStore } from './p2p/referral-store.js';
import { PriceHistory } from './p2p/price-history.js';
import { tryExternalProviders } from './ai/external-providers.js';
import { McpManager, isMcpArgumentError } from './ai/mcp-client.js';
import { pickToolsForMessage } from './ai/mcp-router.js';
import { assignMcpToPeers, callPeerMcp } from './ai/mcp-disperse.js';
import { searchCards } from './ai/mcp-catalog.js';
import { executeTaskCascade, runOneTask, daiStep } from './ai/task-cascade.js';
import { buildReceipt, receiptStepError } from './jobs/receipt.js';
import { presentChatReply, presentProfile, jobPrompt } from './ai/chat-reply.js';
import { resolveQvacTask, taskCatalog } from './ai/qvac-tasks.js';
import { planCatalogCascade } from './ai/mcp-planner.js';
import {
  materializeAttachments, applyAttachmentsToMessages, MAX_ATTACHMENT_BYTES,
  DEFAULT_VISION_MODEL, isVisionModelName, attachmentBypassesRouter,
  stripUnseenFileNotesFromMessages,
} from './ai/chat-attachments.js';
import { needsDatasetLookup, searchDatasets, disambiguateDataset } from './datasets/hf-dataset-search.js';
import { needsHfModelLookup, searchModelsWithFallback, pickRelevantModels, formatModelSuggestions } from './datasets/hf-model-search.js';
import * as hfDatasetManager from './datasets/hf-dataset-manager.js';
import { handleLocalDataset, queryDataset, enabledDatasetIds, servedDatasets } from './datasets/local-dataset.js';
import { handleProgramHttp } from './programs/program-http.js';
import { getProgram, listPrograms, launchProgram, ingestProgram, readArtifact, saveArtifact, artifactPath } from './programs/program-store.js';
import { offerForJob } from './node-offer.js';
import { openStateLog, roomFile } from './programs/state-log.js';
import { serveHfDataset, pullHfDatasetFromPeer } from './datasets/hf-dataset-peer-serve.js';
import * as hfModelManager from './datasets/hf-model-manager.js';
import { applyCorsHeaders, rejectNonLocalStateChange, isTrulyLocalRequest } from './security/api-security.js';
import { AllowanceStore, AllowanceError, signGrant, assertStdioAllowance, stdioCommandDigest } from './security/allowance.js';
import { readLimitedBody, MAX_BODY_BYTES } from './security/bootnode-auth.js';
import { normalizeSkillId } from './security/skill-id.js';
import { buildWalletJobContext, promptPreviewFromJob, jobToSearchDocument, buildAllSearchDocuments, findJobRecord, extractReplyText, PROMPT_PREVIEW_MAX } from './chain/chain-job-index.js';
import { seal as sealChat } from './security/chat-crypto.js';
import { ChatHistorySearch } from './search/chat-history-search.js';
import { ensureMeilisearch, getMeilisearchMasterKey, resolveMeilisearchUrl } from './search/meilisearch-server.js';

// Returns true when a message segment clearly signals it needs live internet data.
// Prevents web_search from firing on general knowledge questions the LLM already knows.
const SOCIAL_SKILL_IDS = new Set(['read_farcaster', 'read_paragraph', 'read_zora', 'dai_identity']);

/** User MCP spec that will spawn a process. HTTP urls and disabled rows are not. */
function _mcpStdioSpec(config, serverId) {
  if (!serverId || !config?.mcpServers) return null;
  const raw = config.mcpServers;
  const spec = Array.isArray(raw)
    ? raw.find(s => s && (s.id === serverId || s.name === serverId))
    : raw[serverId];
  if (!spec || typeof spec !== 'object') return null;
  if (spec.url || !spec.command) return null;
  if (spec.enabled === false || spec.disabled === true) return null;
  return spec;
}

function _isFollowUpQuestion(message) {
  return /\b(link|url|that|this|it|same|previous|above|latest|most recent|last (?:one|post|cast|article)|give me|show me|what was)\b/i.test(message || '');
}

function _answerFromSkillMemory(message, memory) {
  if (!memory?.output) return null;
  const out = memory.output;
  const skillId = memory.skillId;
  const lower = (message || '').toLowerCase();

  if (skillId === 'read_paragraph' && out.posts?.length) {
    const latest = out.posts[0];
    if (/\b(link|url)\b/i.test(message)) {
      return latest.url
        ? `The latest Paragraph post is **"${latest.title}"** (${latest.publishedAt ? new Date(latest.publishedAt * 1000).toLocaleDateString() : 'recent'}):\n\n${latest.url}`
        : `Latest post "${latest.title}" has no URL in the feed.`;
    }
    return `Latest Paragraph post by **${out.author?.displayName || out.author?.handle || 'author'}**:\n\n**${latest.title}**${latest.url ? `\n\n${latest.url}` : ''}\n\n${(latest.excerpt || latest.content || '').slice(0, 500)}`;
  }

  if (skillId === 'read_farcaster' && out.casts?.length) {
    const latest = out.casts[0];
    const profileUrl = out.username ? `https://warpcast.com/${out.username}` : null;
    if (/\b(link|url|profile)\b/i.test(message)) {
      return profileUrl
        ? `Farcaster profile for **@${out.username}**: ${profileUrl}`
        : `_No profile link available._`;
    }
    return `Latest cast by **@${out.username}** (${out.displayName || out.username}):\n\n> ${latest.text}\n\n${latest.channel ? `Channel: #${latest.channel}` : ''}`;
  }

  if (skillId === '__compute__' || memory.fromCompute) {
    const text = typeof out === 'string' ? out : out?.computeOutput;
    if (text && /\b(link|url|repeat|again|what did you|latest|previous|that)\b/i.test(message)) {
      return String(text).slice(0, 8000);
    }
  }

  if (lower.includes('link') || lower.includes('url')) {
    return _formatSkillOutputFallback(skillId, out);
  }
  return null;
}

function qvacGenerationOpts(payload) {
  const opts = {};
  const top = Number(payload?.topLogprobs ?? payload?.top_logprobs);
  if (Number.isFinite(top) && top > 0) {
    opts.topLogprobs = top;
    opts.withUsage = true;
  }
  if (payload?.continueFinalMessage === true || payload?.continue_final_message === true) {
    opts.continueFinalMessage = true;
  }
  return opts;
}

function qvacReplyText(reply) {
  if (reply && typeof reply === 'object') return reply.text;
  return reply;
}

function _mergeHistoryWithChainTurns(history, chainTurns) {
  if (!chainTurns?.length) return history;
  const seen = new Set((history || []).map(h => `${h.role}:${(h.content || '').slice(0, 80)}`));
  const merged = [];
  for (const t of chainTurns) {
    const key = `${t.role}:${(t.content || '').slice(0, 80)}`;
    if (!seen.has(key)) {
      merged.push({
        role: t.role,
        content: t.content,
        ...(t.reasoning ? { reasoning: t.reasoning } : {}),
      });
      seen.add(key);
    }
  }
  return [...merged, ...(history || [])];
}

function _skillLlmSystemPrompt(skillId, skillContext) {
  const social = SOCIAL_SKILL_IDS.has(skillId);
  const base = [
    'You are a helpful assistant. Answer the user\'s question using the real-time data provided.',
    'Rules:',
    '- Write in clear, human-readable Markdown (use ## headings, **bold**, bullet points).',
    '- Do not output raw JSON unless the user asked for JSON or another data format.',
    '- Be specific — include names, numbers, dates, URLs, and post titles from the data.',
    '- If the user asks a follow-up about "the latest" or "a link", use the most recent item in the data.',
  ];
  if (social) {
    base.push(
      '- For social/blog skills: write at least 3 paragraphs — profile summary, main topics/interests, then 3–5 recent posts/casts with titles and links.',
      '- Always include clickable Markdown links when URLs are present in the data.',
      '- Mention follower counts, engagement, sentiment, and channels/topics explicitly.',
    );
  } else if (skillId === 'web_search') {
    base.push('- For search results: summary paragraph, then top results as "- **Title** — snippet" bullets with source links.');
  } else {
    base.push('- For social/profile data: write a substantive natural-language summary, not a one-liner.');
  }
  if (skillContext) base.push(`\nSkill context (how to interpret the data):\n${skillContext}`);
  return base.filter(Boolean).join('\n');
}

function _segmentNeedsWebSearch(segment) {
  const s = segment.toLowerCase();
  // Explicit search intent
  if (/\b(search|google|look up|find out|web search|look into|browse|research)\b/.test(s)) return true;
  // Current / real-time data signals
  if (/\b(today|right now|currently|this (week|month|year)|just now|breaking|live|real.?time)\b/.test(s)) return true;
  // Recency signals
  if (/\b(latest|recent|newest|just (released|announced|happened)|this morning|yesterday|last (week|night|month))\b/.test(s)) return true;
  // News / events
  if (/\b(news|headline|update|score|result|match|game|event|happening)\b/.test(s)) return true;
  // Price / weather / status
  if (/\b(price|cost|rate|exchange rate|weather|forecast|temperature|status|outage)\b/.test(s)) return true;
  // Explicit year references that could be recent
  if (/\b(2024|2025|2026)\b/.test(s)) return true;
  // URL / website references
  if (/https?:\/\/|www\./.test(s)) return true;
  return false;
}

function computeBrainStateRoot(brainDir) {
  if (!brainDir) return null;
  try {
    const h = crypto.createHash('sha256');
    let hasAny = false;
    for (const f of ['weights.json', 'pools.json', 'skill_prefs.json', 'skill_stake_vault.json']) {
      const p = path.join(brainDir, f);
      if (fs.existsSync(p)) { h.update(fs.readFileSync(p)); hasAny = true; }
    }
    const labeledDir = path.join(brainDir, 'labeled');
    if (fs.existsSync(labeledDir)) {
      for (const f of fs.readdirSync(labeledDir).sort()) {
        try { h.update(f); h.update(fs.readFileSync(path.join(labeledDir, f))); hasAny = true; } catch {}
      }
    }
    return hasAny ? h.digest('hex') : null;
  } catch { return null; }
}

// Markdown fallback renderer for skill output when LLM is unavailable or returns nothing.
function _formatSkillOutputFallback(skillId, output) {
  if (!output) return '_No data returned by skill._';
  if (output.error) return `**Error:** ${output.error}`;

  if (skillId === 'web_search') {
    const lines = [`## Search results: ${output.query || ''}`];
    if (output.summary) lines.push(`\n${output.summary}`);
    if (output.results?.length) {
      lines.push('\n### Results');
      for (const r of output.results) {
        const src = r.url ? ` ([source](${r.url}))` : '';
        lines.push(`- **${r.title || 'Result'}** — ${r.snippet || ''}${src}`);
      }
    } else {
      lines.push('\n_No results found. Try a different search query._');
    }
    lines.push(`\n*Source: ${output.source || 'DuckDuckGo'}*`);
    return lines.join('\n');
  }

  if (skillId === 'read_farcaster') {
    if (!output.fid) return '_No Farcaster account found for this address._';
    const lines = [
      `## ${output.displayName || output.username}`,
      `**@${output.username}** · ${(output.followerCount || 0).toLocaleString()} followers · ${(output.followingCount || 0).toLocaleString()} following`,
    ];
    if (output.bio) lines.push(`\n> ${output.bio}`);
    if (output.url) lines.push(`\nProfile: ${output.url}`);
    const a = output.analysis || {};
    if (a.topics?.length) lines.push(`\n**Topics:** ${a.topics.slice(0, 8).map(t => t.word || t).join(', ')}`);
    if (a.channels?.length) lines.push(`**Channels:** ${a.channels.slice(0, 5).join(', ')}`);
    if (a.sentiment?.label) lines.push(`**Tone:** ${a.sentiment.label} (score ${a.sentiment.score ?? '—'})`);
    if (a.avgLikes != null) lines.push(`**Engagement:** ~${a.avgLikes} likes/cast, reply ratio ${Math.round((a.replyRatio || 0) * 100)}%`);
    if (output.casts?.length) {
      lines.push('\n### Recent casts');
      for (const c of output.casts.slice(0, 5)) {
        const when = c.ts ? new Date(c.ts * 1000).toLocaleDateString() : '';
        lines.push(`- ${when ? `*${when}* — ` : ''}${(c.text || '').slice(0, 200)}${c.channel ? ` _(#${c.channel})_` : ''}`);
      }
    }
    return lines.join('\n');
  }

  if (skillId === 'read_paragraph') {
    const author = output.author?.displayName || output.author?.handle || 'Author';
    if (!output.posts?.length) return `_No Paragraph posts found for ${author}._`;
    const lines = [`## ${author} on Paragraph`];
    if (output.author?.bio) lines.push(`\n> ${output.author.bio}`);
    const a = output.analysis || {};
    if (a.topics?.length) lines.push(`\n**Writes about:** ${a.topics.slice(0, 8).map(t => t.word || t).join(', ')}`);
    if (a.publishFrequencyPerMonth) lines.push(`**Frequency:** ~${a.publishFrequencyPerMonth} posts/month`);
    lines.push('\n### Recent posts');
    for (const p of output.posts.slice(0, 5)) {
      const when = p.publishedAt ? new Date(p.publishedAt * 1000).toLocaleDateString() : '';
      const link = p.url ? ` — [Read](${p.url})` : '';
      lines.push(`- **${p.title || 'Untitled'}**${when ? ` (${when})` : ''}${link}`);
      if (p.excerpt) lines.push(`  ${p.excerpt.slice(0, 160)}…`);
    }
    return lines.join('\n');
  }

  // Generic: convert top-level string/number fields to a readable list
  const lines = [];
  for (const [k, v] of Object.entries(output)) {
    if (typeof v === 'string' || typeof v === 'number') lines.push(`- **${k}:** ${v}`);
  }
  return lines.length ? lines.join('\n') : '_Skill returned data with no displayable summary._';
}

// Builtin skills that are ON by default for every node.
// All other skills (community-proposed) start disabled until the node operator enables them.
const DEFAULT_ENABLED_SKILLS = new Set([
  'dai_identity',
  'read_farcaster',
  'read_paragraph',
  'read_zora',
  'code_audit',
  'web_search',

  // Ported reference-knowledge skill packs (src/skills/builtin/external/) —
  // sendaifun/skills, bnb-chain/bnbchain-skills, austintgriffith/ethskills.
  // No live API calls — answered directly from bundled reference docs.
  'bnb_mcp',
  'eth_addresses', 'eth_audit', 'eth_building_blocks', 'eth_concepts',
  'eth_frontend_playbook', 'eth_frontend_ux', 'eth_gas', 'eth_indexing',
  'eth_l2s', 'eth_noir', 'eth_orchestration', 'eth_overview', 'eth_protocol',
  'eth_qa', 'eth_security', 'eth_ship', 'eth_standards', 'eth_testing',
  'eth_tools', 'eth_wallets', 'eth_why',
  'sol_arcium', 'sol_birdeye', 'sol_carbium', 'sol_coingecko', 'sol_ct_alpha',
  'sol_debridge', 'sol_dflow', 'sol_glam', 'sol_helius', 'sol_helius_dflow',
  'sol_helius_phantom', 'sol_inco', 'sol_jupiter', 'sol_kamino', 'sol_lavarage',
  'sol_lifi', 'sol_light_protocol', 'sol_lulo', 'sol_magicblock', 'sol_manifest',
  'sol_marginfi', 'sol_metaplex', 'sol_metengine', 'sol_meteora', 'sol_orca',
  'sol_phantom_connect', 'sol_phantom_wallet_mcp', 'sol_phoenix',
  'sol_pinocchio_development', 'sol_pumpfun', 'sol_pyth', 'sol_quicknode',
  'sol_ranger_finance', 'sol_raydium', 'sol_sanctum', 'sol_sol_incinerator',
  'sol_solana_agent_kit', 'sol_solana_kit', 'sol_solana_kit_migration',
  'sol_squads', 'sol_surfpool', 'sol_svm', 'sol_switchboard', 'sol_wallet_analysis',

  // Euler Finance V2 reference packs (euler-xyz/agent-skills, MIT). Knowledge
  // only — quoting a vault still needs the user's own wallet.
  'euler_vaults', 'euler_data', 'euler_irm_oracles', 'euler_earn', 'euler_advanced', 'euler_sdk',
]);

// Job types that require a paid, signature-verified fee before the node will
// run them at all. An identity scan is compute with skillId dai_identity, so
// it is in this set. Skill work is compute; 'skill' stays listed so an
// un-normalized gossip envelope cannot run free.
const FEE_REQUIRED_JOB_TYPES = new Set(['skill', 'compute']);

// A single fanned-out cascade task (one skill/MCP/LLM-generate step of someone
// else's cascade), gossiped free — the requester already escrowed the whole
// cascade's fee on the parent 'compute' job; this node gets paid its share via
// that parent job's job-settled `contributions` once the cascade finishes, not
// via its own escrow. Deliberately NOT in FEE_REQUIRED_JOB_TYPES.
const CASCADE_TASK_JOB_TYPE = 'cascade-task';

// Canonical hash committing a fee payment to one specific job + miner + amount + nonce,
// so a signature over it can't be replayed against a different job or a higher budget.
// KEEP IN SYNC with the mobile wallet (dev/wallet/src/services/signing.js
// buildJobPaymentTx) and every SDK signer. `currency` joins the preimage as the
// SIXTH key ONLY when non-DAI — existing DAI signers stay valid unmodified.
function computeJobPaymentHash({ jobId, requesterAddress, minerAddress, amount, nonce, currency }) {
  const payload = (currency && currency !== 'DAI')
    ? { jobId, requesterAddress, minerAddress, amount, nonce, currency }
    : { jobId, requesterAddress, minerAddress, amount, nonce };
  return crypto.createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}


// isTrulyLocalRequest lives in api-security.js (nginx-aware loopback check).

// Well-known production bootnodes. Used when no bootnodes are configured
// (e.g. fresh GUI onboarding). Individual users can override via config.bootnodes.
const DEFAULT_BOOTNODES = [
  "https://miner.iamai.kg",
  "https://bootnode.aist.exchange",
];

// How long to wait before re-running public-host detection after it failed.
// Detection failure is often transient (bootnode restarting, port forwarded
// later), so it must never be cached for the whole process lifetime.
const PUBLIC_HOST_RETRY_MS = 10 * 60 * 1000;

// How long _relayToPeerForSkill polls a peer it already knows has the skill
// enabled before giving up on that peer and trying the next one.
const RELAY_SKILL_TIMEOUT_MS = 30_000;

export class DAIMinerNode {
  constructor(config) {
    // Resolve new friendly RPC format ("rpc" + providers) into legacy format
    const resolvedRpc = resolveRpcConfig(config);

    this.config = {
      // Spread raw config first so explicit defaults below take precedence
      ...config,
      wallet: config.wallet,
      computeEnabled: config.computeEnabled !== false,
      inferenceMode: config.inferenceMode || 'auto',
      model: config.model || 'qwen3-1.7b',
      // Fall back to well-known bootnodes when none are configured (e.g. fresh GUI install)
      bootnodes: config.bootnodes?.length ? config.bootnodes : DEFAULT_BOOTNODES,
      rpcEndpoints: resolvedRpc.rpcEndpoints,
      solanaRpc: resolvedRpc.solanaRpc,
      rpc: config.rpc || {},
      rpcOverrides: config.rpcOverrides || {},
    };

    // Load-time model row. A request does not reload the model. The same
    // object is what QVAC reads when the weights load.
    const report = this.config.hardwareReport || readHardwareReport();
    this.hardwareRow = selectHardwareRow(report);
    globalThis.__DAI_HARDWARE_ROW = this.hardwareRow;
    setLoadedContextTokens(parseInt(this.hardwareRow.ctx_size, 10), parseInt(this.hardwareRow.parallel, 10));
    console.log(`[DAI-Miner] Hardware row device=${this.hardwareRow.device} gpu_layers=${this.hardwareRow.gpu_layers} ctx_size=${this.hardwareRow.ctx_size} parallel=${this.hardwareRow.parallel}`);

    this.chain = [];
    this.peers = [];
    this.knownPeers = [];
    this.orphanPool = new Map();   // previousHash → DAIBlock[]

    // Finality: latest bootnode-signed checkpoint we've verified ({height, hash}),
    // and an operator escape hatch to permit deep reorgs during recovery.
    this.finalizedCheckpoint = null;
    this._allowDeepReorg = process.env.DAI_ALLOW_DEEP_REORG === '1';
    this.txMempool = null;         // initialized after walletManager is ready
    // Set of requestIds already included in a mined block. Used to prevent
    // the same scan job being computed and rewarded twice across the network.
    this.minedRequestIds = new Set();

    // Apply custom RPC endpoints from config into process.env so the loaded checker uses them
    this._applyRpcEndpoints();

    delete this.config.region;
    this.jobQueue = new JobQueue();
    // Per-job status + full results for the "search -> poll status -> get verdict/profile/evidence" flow
    // (enables any frontend to connect directly to a discovered node via its walletApiPort)
    this.jobResults = new Map(); // jobId -> {id, status:'queued'|'computing'|'done'|'error', job, result:ScanResult|null, error?:string, createdAt, updatedAt}
    this.currentDifficulty = 3; // start at MIN_DIFFICULTY so the first post-restart block is not ground at a high diff
    this.gossip = new P2PGossip(
      this.config.wallet || 'unknown-miner',
      () => this.peers || [],   // live peer list — updated by discoverAndRegisterWithBootnodes
      () => this.config.bootnodes || DEFAULT_BOOTNODES,
      {
        getIdentityWallet: () => this.identityWallet,
        getSwarm: () => this.swarm,
      },
    );
    // Direct peer transport. Started in start() once the identity wallet is
    // loaded, since the swarm identity is derived from the signing key.
    this.swarm = null;
    // Browser↔signer rendezvous. In-memory and bounded; nothing is persisted.
    this.pairingRelay = new PairingRelay();
    this.chainStore = new ChainStore();
    this.accountBook = new AccountBook(this.chainStore.dataDir);
    const msCfg = this.config.meilisearch || {};
    const msHost = resolveMeilisearchUrl(msCfg);
    this.chatHistorySearch = new ChatHistorySearch({
      enabled: msCfg.mandatory !== false && msCfg.enabled !== false,
      requireMeilisearch: msCfg.mandatory !== false,
      host: msHost,
      apiKey: msCfg.apiKey,
      indexName: msCfg.indexJobs || 'dai-chat-history',
    });
    this._meilisearchServer = null;
    this.walletManager = new WalletManager();
    this.txMempool = new TxMempool(this.walletManager, () => this.txLedger);
    this.txLedger = null; // canonical coinbase+tx replay; rebuilt from chain
    // Chain-derived transaction history. Rebuilt with the ledger, so every node
    // reports the same history for an address rather than only what it submitted.
    this.txIndex = new TxIndex();
    this.p2pOrderStore = new OrderStore();
    this.p2pEscrow = new EscrowManager();
    this.p2pReferral = new ReferralStore();
    this.p2pPriceHistory = new PriceHistory();
    this._p2pSampleTimer = null;
    // push token registry: address → { token, platform, registeredAt }
    this.pushTokens = new Map();
    this.rewardClaimStore = new RewardClaimStore();
    this.balanceJournal = new BalanceJournal(
      path.join(os.homedir(), '.dai-miner', 'chain'),
      this.walletManager
    );

    // Simple quality tracking + reputation for slashing
    this.qualityStats = {
      validSubmissions: 0,
      invalidSubmissions: 0,
      strikes: 0,                    // cumulative bad behavior count
    };
    this.reputation = 1.0; // local strike float. Consensus score is the chain replay.
    this._reputation = new ReputationView();
    this._reputationAppliedHeights = new Set();
    feedbackStore.bind(
      (addr, height) => this._reputationScore(addr, height),
      () => Math.max(0, this._chainTipHeight()),
    );
    this.isTemporarilyRestricted = false;
    this.escrow = new Map(); // jobId → { amount, requesterAddress, minerAddress }
    this._appliedEscrowJobIds = new Set(); // prevents double-debit when block replay re-runs job-escrow
    this._supersededJobs = new Set(); // jobIds a peer already published a result for → stop local compute (first-result-wins)
    this._appliedP2PIds = new Set(); // prevents double-apply of p2p-order/trade transitions during block replay
    this._appliedStateTransitionHeights = new Set(); // prevents double-apply of brain/skill transitions on self-mined blocks
    this._gossipedJobTransitions = new Set(); // jobId:type keys — prevents duplicate pendingBrainTransitions from gossip
    this._activeJobIds   = new Set(); // jobs currently being computed, bounded by the hardware slot cap
    this._pendingJobQueue = [];  // jobs waiting for the active slot, sorted by priority
    // Gossip-reconstructed view of job-board.js's `racers` map: jobId -> Map<claimant, claimedAt>.
    // Built entirely from 'job-claim-intent' envelopes (plus our own claims) so a paid
    // (compute/skill) job racing over gossip — no bootnode board involved — still bounds
    // itself to RACE_REPLICAS concurrent workers instead of every idle miner on the
    // network computing it. Entries age out after CLAIM_LEASE_MS, same lease the board
    // uses to reclaim a slot from a crashed racer. This is a best-effort bound, not an
    // exact one: gossip delivery is best-effort and can lag, so a burst of simultaneous
    // claims from nodes that haven't heard about each other yet can briefly overshoot.
    this._liveClaims = new Map();
    this._pendingProposals = new Map(); // auditJobId → { manifest, code, context, proposerAddress }

    // Future: TEE attestation could further strengthen these guarantees
    // (see docs/tee-protection-architecture.md)

    // Queue of high-quality ScanResults ready to be included in the next block.
    // Persisted to disk so a restart doesn't drop pending compute rewards before
    // they're mined (workers still get paid after the node comes back).
    this._pendingResultsPath = path.join(os.homedir(), '.dai-miner', 'chain', 'pending-results.json');
    this._pendingTransitionsPath = path.join(os.homedir(), '.dai-miner', 'chain', 'pending-transitions.json');
    this.pendingValidResults = this._loadPendingResults();

    // Submission history for pattern detection and strike system (software protection)
    this.submissionHistory = [];

    // Load persisted quality/reputation + history if available
    this._loadQualityState();

    // Resolve mining wallet — must be a DAI-native wallet (dai... address with a local private key).
    const isNativeDAI = addr => addr && addr.startsWith('dai');

    // Persist the resolved mining wallet into the config file that was actually
    // loaded (config._configPath, set by start.js) so the next start reuses it.
    // Falls back to the global path only when the loaded path is unknown.
    this._persistWalletToConfig = (address) => {
      try {
        const cfgPath = this.config._configPath
          || path.join(os.homedir(), '.dai-miner', 'config.json');
        const saved = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
        saved.daiWallet = address;
        saved.wallet    = address;
        fs.writeFileSync(cfgPath, JSON.stringify(saved, null, 2));
      } catch (e) {
        console.warn('[DAI-Miner] Could not persist wallet to config:', e.message);
      }
    };
    // Stale-genesis handling is _migrateChainIfStale (after chain load): it wipes
    // chain-derived state only. Never delete wallets here — genesis allocations
    // are keyed by address, and a key wipe would make them unspendable.

    const candidateAddr = isNativeDAI(this.config.daiWallet) ? this.config.daiWallet
                        : isNativeDAI(this.config.wallet)    ? this.config.wallet
                        : null;

    // Try to load an existing native wallet; fall through to create if missing or stub (no privateKey).
    let resolvedWallet = candidateAddr ? this.walletManager.loadWallet(candidateAddr) : null;
    if (resolvedWallet && !resolvedWallet.privateKey) {
      // A file with sealed key material we cannot open is NOT a stub. Minting a new
      // wallet here silently swaps the user's identity; refuse and say why instead.
      if (this.walletManager.hasSealedKey(candidateAddr)) {
        throw new Error(
          `Wallet ${candidateAddr} is encrypted with a key this node does not have. ` +
          'Restore the original DAI_WALLET_KEY (or ~/.dai-miner/.wallet-key) — refusing to create a new wallet.'
        );
      }
      resolvedWallet = null; // stub wallet — no signing power
    }

    if (!resolvedWallet) {
      // Look for any existing native wallet on disk
      const existing = this.walletManager.listWallets().filter(a => a.startsWith('dai'));
      if (existing.length > 0) {
        resolvedWallet = this.walletManager.loadWallet(existing[0]);
        if (resolvedWallet && !resolvedWallet.privateKey) resolvedWallet = null;
      }
    }

    if (!resolvedWallet) {
      resolvedWallet = this.walletManager.createWallet();
      console.log(`[DAI-Miner] Created new DAI wallet: ${resolvedWallet.address}`);
      // Persist to the SAME config file we loaded so restarts reuse it. Using a
      // hardcoded home path here re-minted a fresh wallet every start whenever the
      // loaded config lived elsewhere (e.g. cwd/config.json in a source-tree run).
      this._persistWalletToConfig(resolvedWallet.address);
    }

    resolvedWallet = this.walletManager.ensureCanonicalAddress(resolvedWallet);
    if (resolvedWallet.address !== (this.config.daiWallet || this.config.wallet)) {
      this.config.daiWallet = resolvedWallet.address;
      this.config.wallet    = resolvedWallet.address;
      this._persistWalletToConfig(resolvedWallet.address);
    } else {
      this.config.daiWallet = resolvedWallet.address;
      this.config.wallet    = resolvedWallet.address;
    }
    this.identityWallet = resolvedWallet;

    console.log(`[DAI-Miner] Mining wallet: ${resolvedWallet.address}`);

    // BrainSync initialized lazily after brain data dir is set (happens on first compute)
    this.brainSync = null; // populated in _initBrainSync()

    // Brain mutations buffered since last block — flushed into block.stateTransitions at mining time
    // Durable, not just in-memory. A P2P escrow lock or release updates balances
    // immediately but only becomes real once a block carries its transition; the
    // ledger is replayed from the chain, so a transition lost to a restart makes
    // the balance change silently revert. Signed `p2p-transition` gossip lets
    // any miner include the object, so a non-mining origin still lands on chain.
    this.pendingBrainTransitions = this._loadPendingTransitions();

    // Skill staking: skillId → { total: number (μDAI), stakers: Map(address → amount) }
    this._skillStakes = new Map();
    this._appliedStakeTxs = new Set(); // txHashes of applied skill-staked/skill-unstaked transitions (prevents double-apply)
    this.SKILL_STAKE_VAULT = null; // address of stake vault wallet, set in _initStakeVault()

    // Per-node skill enable/disable: skills are disabled by default until explicitly enabled.
    // The four builtin skills below are enabled by default; everything else starts off.
    this._skillPrefs         = new Set(); // explicitly enabled skillIds
    this._explicitDisabled   = new Set(); // user-turned-off skills from the default-on set

    // IPFSSync — durability layer for chain + brain state.
    // Point the store at the locally-managed Kubo daemon's ports (config.ipfs)
    // so pins (API) and reads (gateway) hit our node, not the default 8080.
    const ipfsCfg = this.config.ipfs || {};
    this.ipfsSync = new IPFSSync({
      chain:          this.chain,          // live reference
      bootnodes:      this.config.bootnodes,
      identityWallet: this.identityWallet,
      storeOpts: {
        kuboApiBase:     kuboApiUrl(ipfsCfg),
        kuboGatewayBase: kuboGatewayUrl(ipfsCfg),
      },
    });

    // Load built-in skills from src/skills/builtin/ and user skills from brain data dir
    loadAllSkills(getBrainDataDir());
    this._initStakeVault();
    this._loadSkillStakes();
    this._loadSkillPrefs();

    console.log(`[DAI-Miner] Starting node for wallet ${this.config.wallet}`);

    const mode = this.config.inferenceMode;
    const model = this.config.model;
    console.log(`[DAI-Miner] Inference mode: ${mode.toUpperCase()} | Model: ${model}`);

    // Benchmark compute speed (non-blocking)
    this.tflops = null;
    this._tflopsPromise = this.benchmarkTflops().then(t => { this.tflops = t; return t; }).catch(() => null);

    // Run GPU detection asynchronously so it doesn't block startup
    this.detectGpuCapability().then(actualGpu => {
      if (mode === 'cpu') {
        console.log(`[DAI-Miner] → Running in CPU-only mode (good for VPS without GPU)`);
        if (actualGpu.available) {
          console.log(`[DAI-Miner] ⚠️  WARNING: A ${actualGpu.type} GPU was detected, but you are forcing CPU mode.`);
        }
      } else if (mode === 'gpu') {
        console.log(`[DAI-Miner] → GPU acceleration requested`);
        if (!actualGpu.available) {
          console.log(`[DAI-Miner] ⚠️  WARNING: No GPU detected. QVAC will fall back to CPU.`);
        } else {
          console.log(`[DAI-Miner] → Detected: ${actualGpu.type}`);
        }
      } else {
        console.log(`[DAI-Miner] → Auto mode: QVAC will use GPU if available`);
        if (actualGpu.available) {
          console.log(`[DAI-Miner] → Detected GPU: ${actualGpu.type}`);
        }
      }
    });
  }

  _applyRpcEndpoints() {
    const rpcs = this.config.rpcEndpoints || {};
    for (const [chainId, url] of Object.entries(rpcs)) {
      if (url && typeof url === 'string') {
        const envKey = `RPC_${chainId}`;
        process.env[envKey] = url;
        console.log(`[DAI-Miner] Custom RPC for chain ${chainId} → ${url}`);
      }
    }
    if (this.config.solanaRpc) {
      process.env.SOLANA_RPC = this.config.solanaRpc;
      console.log(`[DAI-Miner] Custom Solana RPC → ${this.config.solanaRpc}`);
    }

    // Etherscan (and Etherscan-family) API key — used by many signals
    if (this.config.etherscanApiKey) {
      process.env.ETHERSCAN_API_KEY = this.config.etherscanApiKey;
      console.log(`[DAI-Miner] Etherscan API key configured`);
    }

    // Also expose the new-style config for the GUI / external tools
    if (this.config.rpc && Object.keys(this.config.rpc).length > 0) {
      process.env.DAI_RPC_CONFIG = JSON.stringify(this.config.rpc);
    }
  }

  // Probe nvidia-smi across common install locations on Linux/Windows/Mac.
  // Quotes the path so Windows paths with spaces work.
  _runNvidiaSmi(args, opts = {}) {
    const candidates = [
      'nvidia-smi',
      '/usr/bin/nvidia-smi',
      '/usr/local/bin/nvidia-smi',
      '/opt/cuda/bin/nvidia-smi',
      'C:\\Windows\\System32\\nvidia-smi.exe',
      'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
    ];
    for (const p of candidates) {
      try {
        const cmd = p.includes(' ') ? `"${p}" ${args}` : `${p} ${args}`;
        return _execSync(cmd, { timeout: 6000, ...opts });
      } catch {}
    }
    return null;
  }

  // Query display adapters via wmic (Windows-only, works for NVIDIA/AMD/Intel).
  _wmicGpuNames() {
    if (process.platform !== 'win32') return [];
    try {
      const out = _execSync('wmic path win32_VideoController get Name /value', { timeout: 5000, encoding: 'utf8' });
      return out.split(/\r?\n/).filter(l => l.startsWith('Name=')).map(l => l.slice(5).trim().toLowerCase()).filter(Boolean);
    } catch { return []; }
  }

  // Detect GPU name on macOS using system_profiler (works on Intel + Apple Silicon).
  _macGpuName() {
    if (process.platform !== 'darwin') return null;
    try {
      // Apple Silicon — chip name from system_profiler
      if (process.arch === 'arm64') {
        const out = _execSync('system_profiler SPHardwareDataType', { timeout: 6000, encoding: 'utf8' });
        const m = out.match(/Chip:\s*Apple\s+(M\d+(?:\s+(?:Ultra|Max|Pro))?)/i);
        if (m) return `apple ${m[1].toLowerCase()}`; // e.g. "apple m2 pro"
        return 'apple m1'; // fallback if system_profiler format differs
      }
      // Intel Mac — GPU from display info
      const out = _execSync('system_profiler SPDisplaysDataType', { timeout: 6000, encoding: 'utf8' });
      const m = out.match(/Chipset Model:\s*(.+)/i);
      return m ? m[1].trim().toLowerCase() : null;
    } catch { return process.arch === 'arm64' ? 'apple m1' : null; }
  }

  async benchmarkTflops() {
    const GPU_TFLOPS = {
      // NVIDIA data-center
      'h200': 141.0, 'h100': 134.0, 'a100': 77.6,
      'l40s': 91.6, 'l40': 90.5, 'l4': 30.3, 'a40': 37.4, 'a10g': 31.2, 'a10': 31.2,
      'v100': 14.0, 't4': 8.1,
      // NVIDIA RTX 40xx (longer key first to avoid partial match)
      'rtx 4090': 82.6, 'rtx 4080 super': 52.2, 'rtx 4080': 48.7,
      'rtx 4070 ti super': 44.1, 'rtx 4070 ti': 40.1, 'rtx 4070 super': 35.5, 'rtx 4070': 29.1,
      'rtx 4060 ti': 22.1, 'rtx 4060': 15.1,
      // NVIDIA RTX 30xx
      'rtx 3090 ti': 40.0, 'rtx 3090': 35.6, 'rtx 3080 ti': 34.1, 'rtx 3080': 29.8,
      'rtx 3070 ti': 21.7, 'rtx 3070': 20.4, 'rtx 3060 ti': 16.2, 'rtx 3060': 12.7,
      // NVIDIA RTX 20xx / GTX
      'rtx 2080 ti': 13.4, 'rtx 2080 super': 11.2, 'rtx 2080': 10.6, 'rtx 2070': 7.5,
      'gtx 1080 ti': 11.3, 'gtx 1080': 8.9, 'gtx 1070': 6.5,
      // AMD Radeon RX 7xxx / 6xxx (longer key first)
      'rx 7900 xtx': 61.4, 'rx 7900 xt': 51.6, 'rx 7800 xt': 37.3, 'rx 7700 xt': 27.0,
      'rx 6950 xt': 23.7, 'rx 6900 xt': 23.0, 'rx 6800 xt': 20.7, 'rx 6800': 16.2,
      'rx 6750 xt': 13.9, 'rx 6700 xt': 13.2, 'rx 6700': 11.4,
      // Apple Silicon (GPU cores × peak TFLOPS FP32)
      'apple m3 ultra': 28.0, 'apple m3 max': 14.2, 'apple m3 pro': 7.4, 'apple m3': 3.6,
      'apple m2 ultra': 27.2, 'apple m2 max': 13.6, 'apple m2 pro': 6.8, 'apple m2': 3.4,
      'apple m1 ultra': 21.2, 'apple m1 max': 10.6, 'apple m1 pro': 5.3, 'apple m1': 2.6,
    };

    const lookupName = (name) => {
      for (const [key, tflops] of Object.entries(GPU_TFLOPS)) {
        if (name.includes(key)) return tflops;
      }
      return null;
    };

    // 1. NVIDIA via nvidia-smi (Linux / Windows / Mac with eGPU)
    const nvidiaRaw = this._runNvidiaSmi('--query-gpu=name --format=csv,noheader', { encoding: 'utf8' });
    if (nvidiaRaw) {
      const name = nvidiaRaw.trim().split('\n')[0].trim().toLowerCase();
      const found = lookupName(name);
      if (found) { console.log(`[DAI-Miner] TFLOPS: GPU "${name}" → ${found} TFLOPS`); return found; }
      // Unknown NVIDIA model — estimate from VRAM
      const vramRaw = this._runNvidiaSmi('--query-gpu=memory.total --format=csv,noheader,nounits', { encoding: 'utf8' });
      const vramMb = vramRaw ? parseInt(vramRaw.trim()) : 0;
      const est = vramMb >= 40000 ? 60 : vramMb >= 20000 ? 35 : vramMb >= 10000 ? 20 : vramMb >= 6000 ? 12 : 8;
      console.log(`[DAI-Miner] TFLOPS: GPU "${name}" (~${Math.round(vramMb/1024)}GB VRAM) → ~${est} TFLOPS`);
      return est;
    }

    // 2. macOS — Apple Silicon or Intel dGPU
    if (process.platform === 'darwin') {
      const macName = this._macGpuName();
      if (macName) {
        const found = lookupName(macName);
        if (found) { console.log(`[DAI-Miner] TFLOPS: Mac GPU "${macName}" → ${found} TFLOPS`); return found; }
      }
      if (process.arch === 'arm64') return 2.6; // conservative Apple Silicon fallback
    }

    // 3. Windows — AMD / Intel via wmic
    if (process.platform === 'win32') {
      for (const name of this._wmicGpuNames()) {
        const found = lookupName(name);
        if (found) { console.log(`[DAI-Miner] TFLOPS: GPU "${name}" → ${found} TFLOPS`); return found; }
      }
    }

    // 4. Linux AMD via rocm-smi
    try {
      const rocmOut = _execSync('rocm-smi --showproductname', { timeout: 5000, encoding: 'utf8' });
      const name = (rocmOut.match(/GPU\[\d+\]\s*:\s*Card series:\s*(.+)/i) || [])[1]?.trim().toLowerCase() || '';
      const found = lookupName(name);
      if (found) { console.log(`[DAI-Miner] TFLOPS: AMD GPU "${name}" → ${found} TFLOPS`); return found; }
      if (name) { console.log(`[DAI-Miner] TFLOPS: AMD GPU "${name}" (unknown model) → ~10 TFLOPS`); return 10; }
    } catch {}

    // 5. Linux Intel GPU via lspci (Iris Xe integrated + Arc discrete)
    if (process.platform === 'linux') {
      try {
        const INTEL_TFLOPS = {
          // Intel Arc discrete (longer keys first)
          'arc a770': 17.2, 'arc a750': 14.7, 'arc a580': 11.8, 'arc a380': 7.0, 'arc a310': 3.5,
          // Intel Iris Xe integrated (Alder Lake / Tiger Lake / Raptor Lake)
          'iris xe': 2.1,
          // Older Intel integrated
          'iris plus': 0.8, 'uhd 770': 0.9, 'uhd 750': 0.8, 'uhd 730': 0.7,
          'uhd 720': 0.6, 'uhd 710': 0.5, 'uhd graphics': 0.5,
        };
        const lspciOut = _execSync('lspci', { timeout: 4000, encoding: 'utf8' });
        const gpuLine = lspciOut.split('\n').find(l =>
          (l.includes('VGA') || l.includes('3D controller') || l.includes('Display controller')) &&
          l.toLowerCase().includes('intel')
        );
        if (gpuLine) {
          const gpuName = gpuLine.toLowerCase();
          for (const [key, tflops] of Object.entries(INTEL_TFLOPS)) {
            if (gpuName.includes(key)) {
              console.log(`[DAI-Miner] TFLOPS: Intel GPU "${gpuLine.trim()}" → ${tflops} TFLOPS`);
              return tflops;
            }
          }
          // Unknown Intel GPU — report minimal compute
          console.log(`[DAI-Miner] TFLOPS: Intel GPU detected (unknown model) → ~0.5 TFLOPS`);
          return 0.5;
        }
      } catch {}
    }

    // 6. CPU FP benchmark fallback.
    // Measure single-thread matmul throughput, then scale by core count for an
    // aggregate node estimate (compute jobs parallelize across cores). A pure-JS
    // FP64 loop hits ~1 GFLOP/s per core, so a CPU-only node lands in the sub-TFLOPS
    // (GFLOPS) range — reported honestly as fractional TFLOPS; the landing renders
    // sub-1-TFLOPS totals in GFLOPS instead of rounding them to zero.
    const N = 512;
    const a = new Float64Array(N * N).fill(1.5);
    const b = new Float64Array(N * N).fill(0.7);
    const c = new Float64Array(N * N);
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < N; k++) {
        const aik = a[i * N + k];
        for (let j = 0; j < N; j++) c[i * N + j] += aik * b[k * N + j];
      }
    }
    const elapsed = (performance.now() - t0) / 1000;
    const perCore = (2 * N * N * N) / elapsed / 1e12; // TFLOPS, single thread
    const cores = Math.max(1, os.cpus()?.length || 1);
    const tflops = Math.round(perCore * cores * 1000) / 1000;
    console.log(`[DAI-Miner] TFLOPS: CPU matmul → ${perCore.toFixed(4)}/core × ${cores} cores → ${tflops} TFLOPS`);
    return tflops || 0.001;
  }

  async detectGpuCapability() {
    // NVIDIA — probe multiple paths (PATH may be stripped in pm2/systemd)
    const nvidiaRaw = this._runNvidiaSmi('--query-gpu=name --format=csv,noheader', { encoding: 'utf8' });
    if (nvidiaRaw) {
      return { available: true, type: `NVIDIA ${nvidiaRaw.trim().split('\n')[0].trim()}` };
    }

    // Apple Silicon (always has GPU)
    if (process.platform === 'darwin' && process.arch === 'arm64') {
      const chip = this._macGpuName() || 'Apple Silicon';
      return { available: true, type: chip };
    }

    // Windows — AMD/Intel/other via wmic
    if (process.platform === 'win32') {
      const names = this._wmicGpuNames().filter(n => !n.includes('microsoft') && !n.includes('basic display'));
      if (names.length) return { available: true, type: names[0] };
    }

    // Linux AMD via rocm-smi
    try {
      _execSync('rocm-smi --showproductname', { stdio: 'ignore', timeout: 5000 });
      return { available: true, type: 'AMD ROCm' };
    } catch {}

    // Linux Intel GPU via lspci
    if (process.platform === 'linux') {
      try {
        const lspciOut = _execSync('lspci', { timeout: 4000, encoding: 'utf8' });
        const gpuLine = lspciOut.split('\n').find(l =>
          (l.includes('VGA') || l.includes('3D controller') || l.includes('Display controller')) &&
          l.toLowerCase().includes('intel')
        );
        if (gpuLine) {
          const match = gpuLine.match(/\[([^\]]+)\]$/) || gpuLine.match(/Intel[^:]*:(.*)/i);
          const gpuName = match ? match[1].trim() : 'Intel GPU';
          return { available: true, type: gpuName };
        }
      } catch {}
    }

    return { available: false, type: null };
  }

  /**
   * Ensures the miner has the minimum required RPC / API keys configured.
   * Without these, many signals in the real DAI checker will fail or return poor data.
   */
  _validateRequiredApiKeys() {
    // All signals have public-endpoint fallbacks; missing keys are fine at startup.
    // We just log what's configured so it's visible in the debug log, nothing more.
    const hasSolanaRpc = !!(this.config.solanaRpc || process.env.SOLANA_RPC ||
      this.config.rpc?.solana?.apiKey);
    const hasEvmRpc    = Object.keys(this.config.rpcEndpoints || {}).length > 0 ||
      Object.keys(this.config.rpc || {}).some(k => k !== 'solana' && this.config.rpc[k]?.apiKey);
    const hasEtherscan = !!(this.config.etherscanApiKey || process.env.ETHERSCAN_API_KEY);

    console.log(
      `[DAI-Miner] API keys: solana=${hasSolanaRpc ? 'configured' : 'public fallback'} ` +
      `evm=${hasEvmRpc ? 'configured' : 'public fallback'} ` +
      `etherscan=${hasEtherscan ? 'configured' : 'not set (enrichment signals disabled)'}`
    );
  }

  // Refuses to start if another live process already holds the lock for this
  // data directory — protects the headless/CLI entry points (the Electron app
  // has its own OS-level single-instance lock; this is the equivalent for
  // `node src/miner-node.js` / `node start.js` / the packaged binary).
  _acquireSingleInstanceLock() {
    const lockPath = path.join(os.homedir(), '.dai-miner', 'miner.lock');
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      if (fs.existsSync(lockPath)) {
        const existingPid = parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
        if (existingPid && existingPid !== process.pid) {
          let alive = false;
          try { process.kill(existingPid, 0); alive = true; } catch { alive = false; }
          if (alive) {
            const msg = `Another miner instance is already running (PID ${existingPid}) against this data directory. Refusing to start a second one — stop it first.`;
            console.error(`[DAI-Miner] ${msg}`);
            const err = new Error(msg);
            err.code = 'MINER_LOCK_CONFLICT';
            throw err;
          }
          console.log(`[DAI-Miner] Found a stale lock from PID ${existingPid} (process no longer running) — taking over.`);
        }
      }
      fs.writeFileSync(lockPath, String(process.pid));

      const release = () => {
        try {
          if (fs.existsSync(lockPath) && fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) {
            fs.unlinkSync(lockPath);
          }
        } catch { /* best effort */ }
      };
      process.on('exit', release);
      process.on('SIGINT', () => { release(); process.exit(0); });
      process.on('SIGTERM', () => { release(); process.exit(0); });
    } catch (e) {
      console.warn('[DAI-Miner] Could not acquire single-instance lock (continuing anyway):', e.message);
    }
  }

  async start() {
    console.log('[DAI-Miner] Initializing...');

    // Refuse to start a second instance against the same wallet/chain data dir —
    // two processes writing the same JSON files (wallets, chain, config) at once
    // can corrupt them, and they'd also fight over the same HTTP port.
    this._acquireSingleInstanceLock();

    // Validate that required API keys / RPCs are present before doing anything heavy.
    // Many signals in the real DAI checker require paid or reliable RPC endpoints.
    this._validateRequiredApiKeys();

    // Bind the HTTP port immediately so nginx never 502 during the long startup
    // (balance rebuild + chain sync block the event loop for up to 60-120s).
    // Endpoints that depend on chain state return partial data during init.
    {
      const earlyPort = this.config.walletApiPort || 3456;
      this.startWalletApiServer(earlyPort);
    }

    // Local IPFS (Kubo) — the write backend that makes chain/brain backups
    // work out of the box. Best-effort: if it can't start, pinning is skipped
    // and the node keeps running. Started before syncChain so chain bootstrap
    // from an IPFS snapshot can also use it.
    {
      const ipfsCfg = this.config.ipfs || {};
      this._kuboDaemon = await ensureKubo(ipfsCfg);
      if (this._kuboDaemon) {
        const stopKubo = () => { try { this._kuboDaemon?.stop(); } catch { /* */ } };
        process.on('exit', stopKubo);
        process.on('SIGINT', stopKubo);
        process.on('SIGTERM', stopKubo);
      }
    }

    // 2c-i. QVAC RPC cluster worker — opt-in multi-device model pooling
    // (config.qvacCluster). Off by default: the RPC channel is unauthenticated,
    // so this is for a person's own devices on a shared private topic, never
    // the open miner network. Best-effort: a failed start just leaves this
    // device running solo.
    {
      const clusterCfg = { ...(this.config.qvacCluster || {}) };
      // A phone that opens this space lends on the dai address. An empty topic
      // joins that same private-LAN topic. This stays in memory; config.json
      // is left as the operator saved it.
      const ownWallet = String(this.config.daiWallet || this.config.wallet || '');
      if (/^dai[0-9a-f]{40}$/i.test(ownWallet)) {
        // Phones that open this space lend on the dai address. A saved Devices
        // topic stays in place; discovery also looks on the space address.
        clusterCfg.spaceTopic = ownWallet;
        if (!clusterCfg.topic) {
          clusterCfg.topic = ownWallet;
          clusterCfg.allowRemote = true;
          clusterCfg.autoStart = true;
        }
      }
      try {
        const qvacModels = await getQvacModels();
        // Always apply the saved topic so a later model load discovers phones,
        // even when this machine is not itself announcing a worker.
        if (qvacModels?.configureCluster) qvacModels.configureCluster(clusterCfg);
        if (clusterCfg.autoStart && clusterCfg.topic) {
          const server = await qvacModels.startClusterWorker(clusterCfg);
          if (server) {
            const stopCluster = () => { qvacModels.stopClusterWorker().catch(() => {}); };
            process.on('exit', stopCluster);
            process.on('SIGINT', stopCluster);
            process.on('SIGTERM', stopCluster);
          }
        }
      } catch (e) {
        console.warn(`[DAI-Miner] QVAC cluster setup skipped: ${e.message}`);
      }
    }

    // 3. Bootstrap / sync the chain
    await this.syncChain();

    // 3a. Meilisearch + blockchain chat history index.
    // Search failing must never block mining — chatHistorySearch degrades to
    // disabled mode on its own when the server is unreachable.
    try {
      const msCfg = this.config.meilisearch || {};
      if (msCfg.autoStart !== false) {
        this._meilisearchServer = await ensureMeilisearch({
          host: resolveMeilisearchUrl(msCfg),
          port: msCfg.port,
          bindHost: msCfg.bindHost,
          dataDir: msCfg.dataDir || undefined,
          binaryPath: msCfg.binaryPath,
          startupTimeoutMs: msCfg.startupTimeoutMs,
        });
        if (this._meilisearchServer) {
          const stopMeili = () => { try { this._meilisearchServer?.stop(); } catch { /* */ } };
          process.on('exit', stopMeili);
          process.on('SIGINT', stopMeili);
          process.on('SIGTERM', stopMeili);
        }
        const meiliKey = getMeilisearchMasterKey(msCfg) || this._meilisearchServer?.masterKey;
        if (meiliKey) this.chatHistorySearch.apiKey = meiliKey;
      }
      await this.chatHistorySearch.init();
      const localRecords = this.jobResults ? Array.from(this.jobResults.values()) : [];
      await this.chatHistorySearch.reindexAll(this.chain, localRecords, this._encKeyFor(this.config.wallet));
    } catch (e) {
      console.warn(`[DAI-Miner] Chat-history search disabled — Meilisearch unavailable: ${e.message}`);
      console.warn('[DAI-Miner] Mining continues without search. Fix Meilisearch and restart to re-enable.');
    }

    // 3. Connect to the P2P network
    await this.connectToNetwork();

    // 3b. Sync brain datasets from peers (non-blocking — best effort)
    {
      const brainDir = getBrainDataDir();
      if (brainDir && this.peers?.length) {
        pullDataset(this.peers, brainDir).catch(e => console.warn('[DAI-Miner] Dataset sync failed:', e.message));
      }
    }

    // 4. Start listening for jobs (now using the smart JobQueue)
    this.startJobListener();

    // 5. Start block production — unless running follower-only. A node behind NAT
    // can't propagate the blocks it mines (peers can't reach it to receive them),
    // so it only forks itself against the network and forces constant reorgs on
    // reachable nodes. Follower mode still syncs the chain and computes jobs.
    const miningDisabled = this.config.mining === false || this.config.followerOnly === true
      || process.env.DAI_NO_MINING === '1';
    if (miningDisabled) {
      console.log('[DAI-Miner] Follower-only mode — block production disabled (syncs + computes jobs, does not mine).');
    } else {
      this.startBlockProduction();
      // Proposers pull completed board results and pay the worker who computed
      // them via the next block's coinbase (workers behind NAT can't mine).
      this.startBoardResultCollector();
    }

    // 6. Pull-based compute worker — poll the bootnode job board for work. This is
    // how a node behind NAT (which can't be pushed gossiped jobs) earns compute
    // rewards. Default on; disable with config.computeWorker === false.
    this.startBoardWorker();

    console.log('[DAI-Miner] Node is live and ready to compute.');
    console.log(`[DAI-Miner] Discovered peers: ${this.peers.length}`);

    this._startP2PPriceSampler();
  }

  _startP2PPriceSampler() {
    if (this._p2pSampleTimer || !this.p2pPriceHistory) return;
    const ms = Number(process.env.DAI_P2P_SAMPLE_MS || 60_000);
    const tick = () => {
      try { this.p2pPriceHistory.sample(this.p2pOrderStore); }
      catch (e) { console.warn('[P2P] price sample failed:', e.message); }
    };
    tick();
    this._p2pSampleTimer = setInterval(tick, Number.isFinite(ms) && ms >= 250 ? ms : 60_000);
    if (this._p2pSampleTimer.unref) this._p2pSampleTimer.unref();
  }

  /**
   * Starts a simple HTTP API for the mobile wallet / external tools.
   * Endpoints:
   *   GET /api/wallet/balance?address=xxx
   *   GET /api/wallet/transactions?address=xxx
   */

  // ── Shared routing logic used by /chat/route and /chat/ask ───────────────
  //
  // Task cascade: skills + datasets + MCP tools + HF media models, planned as
  // ordered stages of parallel tasks (see src/ai/task-cascade.js). Preserves
  // legacy single-skill / cascade / sequence / dataset / hf-model shapes for
  // the Electron UI while exposing a unified `tasks` plan for execution.
  // `opts.llm` / `opts.plannerTimeoutMs` let the fee estimator run the real router
  // with a stub planner (it captures the planner prompt and throws, so routing
  // falls back to the deterministic plan) — no model call, same routing code.
  async _routeMessage(message, { llm = null, plannerTimeoutMs = null } = {}) {
    const allSkills = skillsManager.getAllSkills().filter(s => s.context && (s.status === 'active' || s.status === 'proposed'));

    // Enrich skill inputs with global address/username when present
    const ADDR_RE   = /0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}/;
    const ENS_RE    = /\b([\w-]+\.eth)\b/i;
    const HANDLE_RE = /@([\w.-]+)/;
    const addrMatch   = (message || '').match(ADDR_RE);
    const ensMatch    = (message || '').match(ENS_RE);
    const handleMatch = (message || '').match(HANDLE_RE);
    const globalInput = { message };
    if (addrMatch)   globalInput.address  = addrMatch[0];
    if (ensMatch)    globalInput.username  = ensMatch[1].replace(/\.eth$/i, '');
    else if (handleMatch) globalInput.username = handleMatch[1].replace(/\.eth$/i, '');

    let mcpTools = [];
    let catalogCards = [];
    try { mcpTools = this.mcp?.listTools?.() || []; } catch { /* MCP not ready */ }
    try { catalogCards = this.mcp?.listCards?.() || []; } catch { /* MCP not ready */ }

    const catalogCfg = this.config.mcpCatalog || {};
    const planOpts = {
      skills: allSkills,
      mcpTools,
      catalogCards,
      brainDataDir: getBrainDataDir(),
      localDatasetIds: (() => { try { return enabledDatasetIds(getBrainDataDir()); } catch { return []; } })(),
      programIds: (() => { try { return listPrograms(getBrainDataDir()).map(p => p.id); } catch { return []; } })(),
      plannerEnabled: catalogCfg.plannerEnabled !== false && catalogCfg.enabled !== false,
      retrieveK: catalogCfg.retrieveK || 12,
      maxTasks: catalogCfg.maxTasks || 6,
      maxStages: catalogCfg.maxStages || 3,
      maxParallelPerStage: catalogCfg.maxParallelPerStage || 4,
      plannerTimeoutMs: plannerTimeoutMs || catalogCfg.plannerTimeoutMs || 20_000,
    };
    if (planOpts.plannerEnabled) {
      planOpts.llm = llm || (async (prompt) => this._llmChat(
        [{ role: 'user', content: prompt }],
        { model: catalogCfg.plannerModel || this.config.model, timeoutMs: planOpts.plannerTimeoutMs },
      ));
    }
    const plan = await planCatalogCascade(message, planOpts);

    // Stamp global inputs onto skill tasks (address/username extraction)
    if (plan.type === 'tasks') {
      for (const stage of plan.stages || []) {
        for (const t of stage) {
          if (t.kind === 'skill') {
            t.input = { ...globalInput, ...(t.input || {}) };
            const SOCIAL_SKILLS = new Set(['read_farcaster','read_paragraph','read_zora','dai_identity']);
            if (SOCIAL_SKILLS.has(t.skillId) && !t.input.username && !t.input.address) {
              const skill = allSkills.find(s => s.id === t.skillId);
              const triggerWords = new Set((skill?.triggers || []).map(x => x.toLowerCase().split(/\s+/)).flat());
              const words = String(t.segment || message).split(/\s+/).filter(w => w.length >= 2 && !triggerWords.has(w.toLowerCase()));
              const candidate = words[words.length - 1]?.replace(/[^a-zA-Z0-9_.-]/g, '');
              if (candidate && candidate.length >= 2) {
                t.input.username = candidate.replace(/^@/, '');
                t.input.query = candidate;
              }
            }
          }
        }
      }
    }

    // Legacy UI shapes
    if (plan.type === 'chat') return { type: 'chat' };

    const flat = (plan.stages || []).flat();
    const onlySkills = flat.length > 0 && flat.every(t => t.kind === 'skill');

    // create → knowledge-skill sequence
    if (plan.reason?.startsWith('sequence:') && plan.stages?.length === 2) {
      const gen = plan.stages[0][0];
      const sk  = plan.stages[1][0];
      if (gen?.kind === 'llm-generate' && sk?.kind === 'skill') {
        return {
          type: 'sequence',
          creationQuery: gen.query,
          skillId: sk.skillId,
          input: sk.input,
          skillContext: sk.skillContext,
          tasks: plan,
        };
      }
    }

    if (onlySkills && flat.length === 1) {
      const t = flat[0];
      return {
        type: 'skill', skillId: t.skillId, input: t.input, skillContext: t.skillContext,
        reason: plan.reason, tasks: plan,
      };
    }
    if (onlySkills && flat.length > 1) {
      return {
        type: 'cascade',
        jobs: flat.map(t => ({ skillId: t.skillId, input: t.input, skillContext: t.skillContext })),
        reason: plan.reason, tasks: plan,
      };
    }
    if (flat.length === 1 && flat[0].kind === 'hf-model') {
      return { type: 'hf-model', query: flat[0].query || message, tasks: plan };
    }
    if (flat.length === 1 && flat[0].kind === 'dataset') {
      return { type: 'dataset', query: flat[0].query || message, tasks: plan };
    }

    // Mixed cascade (skills + MCP + datasets + media) — new unified type
    return {
      type: 'tasks',
      tasks: plan,
      reason: plan.reason,
      // Also expose a jobs[] of skill tasks for older UI progress labels
      jobs: flat.filter(t => t.kind === 'skill').map(t => ({ skillId: t.skillId, input: t.input, skillContext: t.skillContext })),
    };
  }

  /** Run a task-cascade plan and return the aggregated reply. */
  // Shared by /chat/ask (interactive) and _routeComputePrompt (job-execution time)
  // so a paid compute job can answer a 'sequence' route the same way free chat
  // does, instead of _routeComputePrompt falling through to a generic plain-chat
  // answer for a route type it didn't know how to handle.
  // Returns { reply, skillId, tokensUsed } on success, or null to fall through.
  async _answerSequence(route, { model, message } = {}) {
    try {
      const selModel = model || this.config.model;
      const generated = (await this._llmChat(
        [
          { role: 'system', content: 'You write complete, correct code. Respond with a one-line description, then the code in a fenced code block. Do not explain at length — the code is the answer.' },
          { role: 'user', content: route.creationQuery },
        ],
        { model: selModel, timeoutMs: 60_000 },
      )).trim();
      if (!generated) return null;

      const skillEntry = skillsManager.getSkill(route.skillId);
      const systemContent = [
        'You are a helpful assistant with access to specialized reference documentation.',
        'Use the reference material below to analyze the content that was just generated. Be specific and practical.',
        `\nReference documentation (${route.skillId}):\n${(skillEntry?.context || '').slice(0, SKILL_CONTEXT_MAX)}`,
      ].join('\n');
      const userContent = `Generated content:\n${generated}\n\nTask: ${route.input?.query || route.input?.message || message}`;
      const analysis = (await this._llmChat(
        [{ role: 'system', content: systemContent }, { role: 'user', content: userContent }],
        { model: selModel, timeoutMs: 40_000 },
      )).trim();

      const reply = `${generated}\n\n---\n\n${analysis || `(${route.skillId} analysis unavailable)`}`;
      const tokensUsed = Math.ceil((systemContent.length + userContent.length + reply.length) / 4);
      return { reply, skillId: route.skillId, tokensUsed };
    } catch (e) {
      console.warn('[sequence] pipeline error:', e.message);
      return null;
    }
  }

  // Returns { reply, skillId: 'hf-model', tokensUsed, hfModels } or null.
  async _answerHfModel(route, { model } = {}) {
    try {
      const selModel = model || this.config.model;
      const candidates = await searchModelsWithFallback(route.query);
      const models = await pickRelevantModels(route.query, candidates, { model: selModel });
      const reply = formatModelSuggestions(route.query, models);
      if (!reply) return null;
      const tokensUsed = Math.ceil((String(route.query || '').length + reply.length) / 4);
      return { reply, skillId: 'hf-model', tokensUsed, hfModels: models.map(m => m.id) };
    } catch (e) {
      console.warn('[hf-model] pipeline error:', e.message);
      return null;
    }
  }

  // Returns { reply, skillId: 'dataset', tokensUsed, datasetId } on a direct answer,
  // { needsDownload: {...} } when nobody has the dataset installed (only /chat/ask's
  // interactive flow can act on this — a job just treats it as "can't answer this
  // way" and falls through to plain chat), or null to fall through.
  async _answerDataset(route, { model, message, history, forcedDatasetId } = {}) {
    try {
      const selModel = model || this.config.model;
      const brainDataDir = getBrainDataDir();
      const namedLocal = !forcedDatasetId && brainDataDir
        ? enabledDatasetIds(brainDataDir).find(id => String(message || route?.query || '').toLowerCase().includes(String(id).toLowerCase()))
        : null;
      const earlyId = forcedDatasetId || namedLocal;
      if (earlyId && brainDataDir) {
        const localHit = await queryDataset(brainDataDir, earlyId, { query: route.query || message, local: true });
        if (!localHit.notLocal) {
          if (localHit.enabled === false) return null;
          const systemContent = [
            'You are answering from a file the operator added on this node.',
            'Use only the rows below. Do not invent columns that are not in the rows.',
            `\nDataset: ${earlyId}\nRows:\n${localHit.slice || '(no matching rows)'}`,
          ].join('\n');
          const reply = (await this._llmChat(
            [{ role: 'system', content: systemContent }, { role: 'user', content: message }],
            { model: selModel, timeoutMs: 40_000 },
          )).trim();
          if (!reply) return null;
          const tokensUsed = Math.ceil((systemContent.length + String(message || '').length + reply.length) / 4);
          return { reply, skillId: 'dataset', tokensUsed, datasetId: earlyId };
        }
      }
      const candidates = forcedDatasetId ? [] : await searchDatasets(route.query);
      const datasetId = forcedDatasetId || await disambiguateDataset(route.query, candidates, { model: selModel });

      if (datasetId && brainDataDir && hfDatasetManager.isInstalled(brainDataDir, datasetId)) {
        const slice = hfDatasetManager.loadRelevantSlice(brainDataDir, datasetId, route.query);
        const systemContent = [
          'You are a helpful assistant answering using data from a Hugging Face dataset.',
          'Use the dataset rows below to answer the user\'s question. Write in clear, human-readable Markdown.',
          `\nDataset: ${datasetId}\nRelevant rows:\n${slice || '(no matching rows found in the installed dataset)'}`,
        ].join('\n');
        const reply = (await this._llmChat(
          [{ role: 'system', content: systemContent }, { role: 'user', content: message }],
          { model: selModel, timeoutMs: 40_000 },
        )).trim();
        if (!reply) return null;
        const tokensUsed = Math.ceil((systemContent.length + String(message || '').length + reply.length) / 4);
        return { reply, skillId: 'dataset', tokensUsed, datasetId };
      }

      if (datasetId) {
        const peerReply = await this._relayToPeerForDataset(message, history || [], datasetId);
        if (peerReply) {
          const tokensUsed = Math.ceil((String(message || '').length + peerReply.length) / 4);
          return { reply: peerReply, skillId: 'dataset', tokensUsed, datasetId, _fromPeer: true };
        }
        const meta = candidates.find(c => c.id === datasetId) || { id: datasetId };
        return { needsDownload: { datasetId, description: meta.description || '', estimatedSizeBytes: meta.sizeBytes || null } };
      }
      return null; // no relevant dataset found
    } catch (e) {
      console.warn('[dataset] pipeline error:', e.message);
      return null;
    }
  }

  // Multi-peer cascade fan-out activation. job-settled transitions are
  // applied purely locally per node (not part of the chainWork-validated
  // ledger replay — see tx-ledger.js), so a node that doesn't understand
  // `contributions` on that transition would silently under-credit instead
  // of rejecting the block — too risky to gate behind a future chain height
  // with no adoption signal. Instead this activated with the v0.4.41 genesis
  // fork: every node on this chain's history runs code that already
  // understands `contributions` (an old node is genesis-mismatch-rejected
  // long before it would ever see one), so there is no in-between state left
  // to protect against — hence unconditional here. See
  // `~/.claude/plans/sunny-waddling-wilkinson.md` Phase 2 for the original
  // design and `~/.claude/plans/squishy-munching-thunder.md` Phase 4 for the
  // activation decision. Kept as its own method, rather than inlining `true`
  // at every call site, as a single seam if a future kill-switch is needed.
  _cascadeFanOutActive() {
    return true;
  }

  /**
   * Run a cascade 'skill' task, whichever of the two skill shapes it is.
   *
   * skillsManager.runSkill only knows how to run a *coded* skill (a sandboxed
   * run.js) — it throws "has no run.js" for a context-only reference skill
   * (eth_*, sol_*, bnb_mcp, euler_* — see DEFAULT_ENABLED_SKILLS, "No live API
   * calls — answered directly from bundled reference docs"). The single-skill
   * route path (_answerSkillRoute-ish code above) already branches on
   * `!skillEntry.code && skillEntry.context` to answer from that reference
   * material via a plain LLM call instead; the task-cascade executor had no
   * equivalent, so ANY cascade that picked up one of those dozens of
   * knowledge-only skills failed that specialist on every single run. This is
   * the same branch, reused here so both entry points agree.
   */
  async _runSkillForCascade(skillId, input, { model, timeoutMs = 40_000 } = {}) {
    const skillEntry = skillsManager.getSkill(skillId);
    if (skillEntry && !skillEntry.code && skillEntry.context) {
      const systemContent = knowledgeSkillSystemPrompt(skillId, skillEntry.context);
      const question = input?.message || input?.query || '';
      const reply = (await this._llmChat(
        [{ role: 'system', content: systemContent }, { role: 'user', content: question }],
        { model: model || this.config.model, timeoutMs },
      ) || '').trim();
      return {
        output: reply || `(${skillId}: no answer produced)`,
        tokensUsed: Math.max(1, Math.ceil((question.length + reply.length) / 4)),
      };
    }
    return skillsManager.runSkill(skillId, input, this.config);
  }

  /**
   * Phase 2 fan-out: submit ONE cascade task (a skill or MCP call — never the
   * LLM synthesis itself, which stays with the coordinator) as its own
   * gossiped 'cascade-task' job, no separate escrow (paid later via the
   * parent job's job-settled `contributions`), and wait a bounded time for a
   * peer to claim+compute it. Returns { output, tokensUsed, address } or null
   * to fall back to local execution — a slow/absent peer market must never
   * block an answer. Callers must check _cascadeFanOutActive() first; this
   * has no effect of its own otherwise reachable in today's default config.
   */
  async _dispatchCascadeTask(cascadeTask, model) {
    try {
      const peers = await this._getComputePeers().catch(() => []);
      if (!peers.length) return null;

      const subJobId = `cascade-task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      // scoreJobForMiner() scores any job with no `fee` at exactly 0, which
      // onNewJob treats as "ignore" — every receiving peer would silently drop
      // this job and never compute it without an explicit nonzero fee here.
      // Matches the same fallback the /job HTTP handler uses for a job with no
      // maxBudget. (Could scale with the parent job's own budget for priority
      // parity with regular jobs — flat for now, simplicity over optimality.)
      const subJob = { id: subJobId, type: CASCADE_TASK_JOB_TYPE, model: model || this.config.model, fee: 10_000_000, payload: { cascadeTask } };
      if (!this.jobResults) this.jobResults = new Map();
      this.jobResults.set(subJobId, {
        id: subJobId, status: 'queued', job: subJob, result: null, error: null,
        createdAt: Date.now(), updatedAt: Date.now(),
      });
      await this.gossip.publish('new-job', subJob).catch(() => {});

      const DISPATCH_TIMEOUT_MS = 12_000;
      const deadline = Date.now() + DISPATCH_TIMEOUT_MS;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 500));
        const rec = this.jobResults.get(subJobId);
        if (rec?.status === 'done' && rec.result) {
          return {
            output: rec.result.output ?? null,
            tokensUsed: rec.result.tokensUsed || 0,
            address: rec.resultMiner || null,
          };
        }
        if (rec?.status === 'error') return null;
      }
      return null; // no peer answered in time
    } catch {
      return null;
    }
  }

  async _runTaskCascade(plan, { model, message, maxBudget, gasPrice } = {}) {
    const mcpIds = [...new Set((plan.stages || []).flat().filter(t => t.kind === 'mcp').map(t => t.server).filter(Boolean))];
    let assignment = null;
    // /api/mcp/execute is localhost-only, so a remote peer either refuses the
    // connection ("fetch failed") or returns 403. Default dispersal just delayed
    // every tool and then ran it here. Opt in with mcpCatalog.disperse === true
    // only on a network where that route is actually reachable.
    if (mcpIds.length && this.config.mcpCatalog?.disperse === true) {
      const peers = await this._getComputePeers().catch(() => []);
      assignment = assignMcpToPeers(mcpIds, peers);
      this._mcpAssignment = assignment;
    } else {
      this._mcpAssignment = null;
    }
    // Local (not instance-level) accumulator — a per-call total, safe under
    // concurrent cascades on the same node. Billing needs a real number here:
    // without it, a cascade settles on tokensUsed=0/undefined regardless of how
    // many skills/MCPs/LLM calls it actually ran (see settleFee in gas-estimator.js).
    let cascadeTokens = 0;
    const estTokens = (s) => Math.ceil(String(s ?? '').length / 4);
    // Per-contributor tally (coordinator's own wallet, or a peer that computed a
    // fanned-out task) — always tracked, but only used for job-settled
    // `contributions` once _cascadeFanOutActive(). Harmless/unused otherwise.
    const contributions = [];
    const fanOutActive = this._cascadeFanOutActive();
    // Budget enforcement: tokens spent across every task (this node's own work
    // plus any fanned-out peer's) must never exceed what the requester actually
    // paid for. No maxBudget (the free Private-mode /api/chat path, which never
    // reaches here with one) means no cap at all. A skill/MCP call can't be cut
    // mid-call, so once the budget is gone the next one is skipped outright
    // (task marked failed — executeTaskCascade's aggregator already handles a
    // failed task gracefully); an LLM call gets truncated mid-generation via
    // hardTokenCap instead, so a reply can end mid-sentence rather than either
    // overrunning the budget or being dropped entirely. Checked at the start of
    // each task, which is a strong but not perfectly atomic guarantee for tasks
    // that start concurrently within the same parallel stage — the hard backing
    // guarantee that the REQUESTER is never charged past maxBudget regardless
    // is settleFee's own Math.min cap (gas-estimator.js), unaffected by this.
    const budgetTokens = (maxBudget != null && gasPrice > 0) ? Math.floor(maxBudget / gasPrice) : null;
    const remainingTokens = () => (budgetTokens == null ? Infinity : Math.max(0, budgetTokens - cascadeTokens));
    const runners = {
      model: model || this.config.model,
      getBrainDataDir,
      queryLocalDataset: (datasetId, opts) => this._queryLocalDataset(datasetId, opts),
      // Used by runOneTask's 'hf-model' case to tell the user when a peer
      // already has a matching generation model installed, instead of only
      // ever suggesting a model to go install themselves.
      findPeersWithModel: async (modelId) => {
        try { return await this._peersWithStatus(s => s?.installedHfModels?.includes(modelId)); }
        catch { return []; }
      },
      runExec: async (spec) => this._runExecJob({
        exec: spec?.exec || spec,
        channel: spec?.channel,
        channelId: spec?.channelId,
        quotedTick: spec?.quotedTick,
      }),
      launchProgram: (task) => this._launchStoredProgram(task),
      runSkill: async (skillId, input) => {
        if (remainingTokens() <= 0) throw new Error('Fee budget exhausted — skipped');
        if (fanOutActive) {
          const dispatched = await this._dispatchCascadeTask({ kind: 'skill', skillId, input }, model);
          if (dispatched) {
            cascadeTokens += dispatched.tokensUsed;
            contributions.push({ address: dispatched.address, tokensUsed: dispatched.tokensUsed });
            return daiStep(dispatched.output, { tokensUsed: dispatched.tokensUsed });
          }
        }
        const { output, tokensUsed, computeMs = 0 } = await this._runSkillForCascade(skillId, input, { model });
        const used = tokensUsed || estTokens(JSON.stringify(output));
        cascadeTokens += used;
        contributions.push({ address: this.config.wallet, tokensUsed: used });
        return daiStep(output, { tokensUsed: used, computeMs });
      },
      callMcp: async (toolName, args) => {
        if (remainingTokens() <= 0) throw new Error('Fee budget exhausted — skipped');
        if (!this.mcp?.callTool) throw new Error('MCP not initialized');
        await this._initMcp();
        if (fanOutActive) {
          const dispatched = await this._dispatchCascadeTask({ kind: 'mcp', tool: toolName, arguments: args || {} }, model);
          if (dispatched) {
            cascadeTokens += dispatched.tokensUsed;
            contributions.push({ address: dispatched.address, tokensUsed: dispatched.tokensUsed });
            return daiStep(dispatched.output, { tokensUsed: dispatched.tokensUsed });
          }
        }
        const out = await this._dispatchMcp(toolName, args || {}, assignment);
        const used = estTokens(out);
        cascadeTokens += used;
        contributions.push({ address: this.config.wallet, tokensUsed: used });
        return daiStep(out, { tokensUsed: used });
      },
      // The LLM synthesis step (including final aggregation) always stays with
      // this node — only specialist skill/MCP calls fan out to peers.
      llm: async (messages, opts = {}) => {
        const cap = remainingTokens();
        if (cap <= 0) throw new Error('Fee budget exhausted — skipped');
        const text = await this._llmChat(messages, {
          model: opts.model || model, timeoutMs: opts.timeoutMs || 60_000,
          ...(cap === Infinity ? {} : { hardTokenCap: cap }),
        });
        const promptChars = messages.reduce((n, m) => n + (m.content?.length || 0), 0);
        const used = estTokens(text) + Math.ceil(promptChars / 4);
        cascadeTokens += used;
        contributions.push({ address: this.config.wallet, tokensUsed: used });
        return text;
      },
    };
    try {
      const result = await executeTaskCascade(plan, runners, message);
      const merged = new Map();
      for (const c of contributions) {
        if (!c.address) continue;
        merged.set(c.address, (merged.get(c.address) || 0) + (c.tokensUsed || 0));
      }
      return { ...result, tokensUsed: cascadeTokens, contributions: [...merged].map(([address, tokensUsed]) => ({ address, tokensUsed })) };
    } finally {
      this._mcpAssignment = null;
    }
  }

  /**
   * Run an MCP tool locally, or on a hashed peer when dispersal assigned one.
   * Peer failures fall back to local so chat still answers.
   */
  async _dispatchMcp(qualifiedName, args, assignment) {
    const sep = String(qualifiedName).indexOf('__');
    const serverId = sep >= 0 ? qualifiedName.slice(0, sep) : null;
    const toolName = sep >= 0 ? qualifiedName.slice(sep + 2) : qualifiedName;
    const peer = serverId && assignment?.get?.(serverId);
    if (peer && peer !== 'local') {
      try {
        const text = await callPeerMcp(peer, { server: serverId, tool: toolName, arguments: args });
        return typeof text === 'string' ? text : JSON.stringify(text);
      } catch (e) {
        if (isMcpArgumentError(e)) {
          console.warn(`[MCP] ${qualifiedName} rejected (bad arguments): ${e.message} — not retrying locally`);
          throw e;
        }
        console.warn(`[MCP] peer ${peer} failed for ${qualifiedName}: ${e.message} — local fallback`);
      }
    }
    // A stdio server inherits this process environment. Refuse before the
    // local call when no grant already covers that command. The cascade
    // records the error on the specialist and keeps going. The failure
    // string stays off the result profile that the block hash fingerprints.
    const spec = _mcpStdioSpec(this.config, serverId);
    if (spec) {
      const store = typeof this._allowances === 'function' ? this._allowances() : null;
      assertStdioAllowance(store, serverId, spec);
    }
    return this.mcp.callTool(qualifiedName, args || {});
  }

  /** Sanitize model ids from clients (guards against UI bugs like model="model_used"). */
  _resolveRequestModel(raw, { hasImages = false } = {}) {
    const BAD = /^(model_used|modelused|undefined|null|model)$/i;
    let m = (raw && typeof raw === 'string' && !BAD.test(raw.trim())) ? raw.trim() : null;
    if (!m) m = this.config.model || 'qwen3-1.7b';
    if (hasImages && !isVisionModelName(m)) {
      // Prefer a vision model so image attachments actually work.
      return DEFAULT_VISION_MODEL;
    }
    return m;
  }

  /**
   * Fee estimate for a job/chat request — see jobs/estimate.js. Read-only: routing runs
   * the real router with a stub planner, files are sized not staged, and no skill, MCP
   * tool or model is executed.
   */
  async _estimateJob(input) {
    const qvac = await getQvacModels().catch(() => null);
    // The node's own token metering (qvac.estimateMessagesTokens); mirrored only so the
    // estimate still works when the inference backend is disabled on this device.
    const localEst = (messages, systemPrompt) => {
      const rows = [...(messages || [])];
      if (systemPrompt) rows.push({ content: systemPrompt });
      let chars = 0;
      for (const m of rows) chars += (m?.content?.length || 0) + 4;
      return Math.ceil(chars / 4);
    };
    return estimateJob(input, {
      qvac: { estimateMessagesTokens: qvac?.estimateMessagesTokens || localEst },
      config: this.config,
      maxAttachmentBytes: MAX_ATTACHMENT_BYTES,
      resolveModel: (m, opts) => this._resolveRequestModel(m || this.config.model, opts),
      normalizeCurrency,
      isKnownCurrency: isKnownAsset,
      quoteFee: (tokens, currency) => feeForLive(tokens, currency, { orderStore: this.p2pOrderStore, config: this.config }),
      getSkill: (id) => skillsManager.getSkill(id),
      isSkillEnabled: (id) => this.isSkillEnabled(id),
      route: async (prompt) => {
        let plannerPrompt = null;
        const route = await this._routeMessage(prompt, {
          plannerTimeoutMs: 1,
          llm: async (p) => { plannerPrompt = p; throw new Error('estimate-dry-run'); },
        });
        return { route, plannerPrompt };
      },
      datasetSlice: async (datasetId, prompt) => {
        const dir = getBrainDataDir();
        if (dir) {
          try {
            const local = await queryDataset(dir, datasetId, { query: prompt, local: true });
            if (!local.notLocal) {
              return { installed: local.enabled !== false, enabled: local.enabled !== false, slice: local.enabled ? (local.slice || null) : null };
            }
          } catch { /* a bad id is not a local dataset */ }
        }
        if (!dir || !hfDatasetManager.isInstalled(dir, datasetId)) return { installed: false, slice: null };
        return { installed: true, slice: hfDatasetManager.loadRelevantSlice(dir, datasetId, prompt) };
      },
      history: async (requesterAddress, clientHistory) => {
        let history = Array.isArray(clientHistory) ? clientHistory : [];
        if (requesterAddress) {
          const localRecords = this.jobResults ? Array.from(this.jobResults.values()) : [];
          const ctx = buildWalletJobContext(this.chain, requesterAddress, { limit: 20, localRecords, chatTurnLimit: 8, decryptKey: this._encKeyFor(requesterAddress) });
          history = _mergeHistoryWithChainTurns(history, ctx.chatTurns);
        }
        return history;
      },
      feedbackGuidance: () => this._feedbackGuidance(),
      skillSystemPrompt: _skillLlmSystemPrompt,
      socialSkillIds: SOCIAL_SKILL_IDS,
      mcpToolExists: this.mcp?.listTools
        ? (tool) => (this.mcp.listTools() || []).some(t => t.name === tool || `${t.server}__${t.tool}` === tool)
        : undefined,
    });
  }

  _openFirewallPort(port) {
    const p = process.platform;
    const bin = process.execPath;
    try {
      if (p === 'darwin') {
        const fw = '/usr/libexec/ApplicationFirewall/socketfilterfw';
        _execSync(`"${fw}" --add "${bin}"`, { stdio: 'ignore', timeout: 5000 });
        _execSync(`"${fw}" --unblockapp "${bin}"`, { stdio: 'ignore', timeout: 5000 });
      } else if (p === 'linux') {
        try { _execSync(`ufw allow ${port}/tcp comment dai-miner`, { stdio: 'ignore', timeout: 5000 }); } catch {}
        try { _execSync(`iptables -C INPUT -p tcp --dport ${port} -j ACCEPT 2>/dev/null || iptables -I INPUT -p tcp --dport ${port} -j ACCEPT`, { stdio: 'ignore', timeout: 5000 }); } catch {}
      } else if (p === 'win32') {
        _execSync(`netsh advfirewall firewall add rule name="DAI Miner API" dir=in action=allow protocol=TCP localport=${port}`, { stdio: 'ignore', timeout: 5000 });
      }
    } catch { /* no firewall access — OS may still allow it */ }
  }

  startWalletApiServer(port = 3456) {
    const server = http.createServer((req, res) => {
      applyCorsHeaders(req, res);
      // Hard cap every request body so a public :3456 cannot be memory-DoS'd.
      // Handlers still concatenate chunks; destroy() stops the stream.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        let _bodyBytes = 0;
        req.on('data', (chunk) => {
          _bodyBytes += chunk.length;
          if (_bodyBytes > MAX_BODY_BYTES) req.destroy();
        });
      }

      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        return res.end();
      }

      res.setHeader('Content-Type', 'application/json');

      const url = new URL(req.url, `http://${req.headers.host}`);

      if (serveUnity(req, res, url.pathname)) return;
      if (serveLanding(req, res, url.pathname)) return;

      if (rejectNonLocalStateChange(req, res, url.pathname)) return;

      // OpenAI-compatible API (/openai/v1/*) — self-contained, does not touch /v1 or /api/chat.
      if (url.pathname === '/openai' || url.pathname.startsWith('/openai/')) {
        this._openaiHandler ||= createOpenAIHandler(this, { getQvacModels, isTrulyLocalRequest, materializeAttachments, maxAttachmentBytes: MAX_ATTACHMENT_BYTES });
        return this._openaiHandler(req, res, url);
      }

      // Health probe used by SDK node-discovery (HEAD or GET /healthz)
      if (url.pathname === '/healthz') {
        return res.end(JSON.stringify({ status: 'ok', node: 'dai-miner' }));
      }

      // ── Fee estimate: POST/GET /api/estimate ─────────────────────────────────
      // The eth_estimateGas analog. Body = the job/chat fields (prompt, messages, history,
      // attachments, skillId, mcp, dataset, currency, maxOutputTokens, …); returns the AI
      // tokens the pipeline will use, the minimum fee this node accepts, and a recommended
      // budget. Read-only — nothing is executed or paid. See src/jobs/estimate.js.
      if (url.pathname === '/api/estimate' && (req.method === 'POST' || req.method === 'GET')) {
        const answer = async (input) => {
          try {
            return res.end(JSON.stringify(await this._estimateJob(input)));
          } catch (e) {
            if (e instanceof EstimateError) {
              res.statusCode = e.status;
              return res.end(JSON.stringify({
                error: e.message,
                code: e.code,
                ...(e.param ? { param: e.param } : {}),
                ...(e.contextTokens != null ? { contextTokens: e.contextTokens } : {}),
              }));
            }
            console.warn('[estimate] failed:', e.message);
            res.statusCode = 500;
            return res.end(JSON.stringify({ error: 'estimate failed: ' + e.message, code: 'estimate_failed' }));
          }
        };
        if (req.method === 'GET') {
          const q = url.searchParams;
          const input = {};
          for (const k of ['prompt', 'type', 'model', 'currency', 'skillId', 'dataset', 'requesterAddress', 'address']) if (q.has(k)) input[k] = q.get(k);
          if (q.has('maxOutputTokens')) input.maxOutputTokens = Number(q.get('maxOutputTokens'));
          if (q.has('max_tokens')) input.max_tokens = Number(q.get('max_tokens'));
          if (q.has('contextTokens')) input.contextTokens = Number(q.get('contextTokens'));
          if (q.has('mcp')) input.mcp = q.getAll('mcp').flatMap(v => v.split(',')).filter(Boolean);
          if (q.get('route') === 'false') input.route = false;
          return answer(input);
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          let input;
          try { input = body ? JSON.parse(body) : {}; }
          catch { res.statusCode = 400; return res.end(JSON.stringify({ error: 'Request body must be JSON', code: 'invalid_json' })); }
          answer(input);
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/miner/info') {
        const queueLength = this.jobResults
          ? Array.from(this.jobResults.values()).filter(r => ['queued', 'computing'].includes(r.status)).length
          : 0;
        const rep = feedbackStore.getReputation(this.config.wallet);
        return res.end(JSON.stringify({
          minerAddress:  this.config.wallet,
          gasPrice:      this.config.gasPrice || GAS.DEFAULT_GAS_PRICE,
          model:         this.config.model || 'qwen2.5:1.5b',
          queueLength,
          reputation:    rep,
        }));
      }

      // ── Display-currency rates: GET /api/rates/display?currency=RUB ─────────
      // What one unit of DAI and of every stablecoin is worth in the currency
      // the user chose to read balances in. Shared by the desktop app and the
      // phone so the two cannot show different numbers for the same wallet.
      if (req.method === 'GET' && url.pathname === '/api/rates/display') {
        const want = url.searchParams.get('currency') || this.config.displayCurrency || 'USD';
        // Promise chain, not await: this handler is not async.
        displayRates(want, { orderStore: this.p2pOrderStore })
          .then(rates => res.end(JSON.stringify(rates)))
          .catch(e => res.end(JSON.stringify({ unavailable: true, reason: 'error', message: e.message, currency: want })));
        return;
      }

      // Asset registry — tickers, decimals, display names for every on-chain asset.
      if (url.pathname === '/api/assets') {
        // Gas prices are quoted live off the P2P book (forex second), so a
        // currency nobody makes a market in is reported as unavailable rather
        // than carrying a stale shipped number.
        const gasPrices = {}, gasUnavailable = [];
        for (const t of Object.keys(ASSETS)) {
          const q = feeForLive(1e9, t, { orderStore: this.p2pOrderStore, config: this.config });
          if (q.unavailable) { gasUnavailable.push(t); continue; }
          gasPrices[t] = { perDAI: q.display, source: q.source, ...(q.via ? { via: q.via } : {}) };
        }
        return res.end(JSON.stringify({ assets: listAssets(), gasPrices, gasUnavailable }));
      }

      if (url.pathname === '/api/wallet/balance') {
        const address = url.searchParams.get('address') || (this.config.daiWallet || this.config.wallet);
        if (!address) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: 'address required' }));
        }
        const confirmed  = this._confirmedBalance(address);
        const pendingOut = this.txMempool ? (this.txMempool.pendingOut.get(`${address}:DAI`) || 0) : 0;
        const pendingIn  = this.txMempool
          ? this.txMempool.getPending(1000).filter(tx => tx.to === address && normalizeCurrency(tx.currency) === 'DAI').reduce((s, tx) => s + tx.amount, 0)
          : 0;
        const balance = Math.max(0, confirmed - pendingOut + pendingIn);
        // Per-asset balances (stablecoins). Raw integer units + display value.
        const assetsOut = {};
        const held = this._confirmedAssets(address);
        for (const [t, raw] of Object.entries(held)) {
          const pOut = this.txMempool ? (this.txMempool.pendingOut.get(`${address}:${t}`) || 0) : 0;
          const eff = Math.max(0, raw - pOut);
          assetsOut[t] = { raw: eff, display: assetFromRaw(t, eff) };
        }
        return res.end(JSON.stringify({ address, balance, confirmed, pendingOut, pendingIn, assets: assetsOut }));
      }

      if (url.pathname === '/api/wallet/nonce') {
        const address = url.searchParams.get('address');
        if (!address) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: 'address required' }));
        }
        const nonce = this._confirmedNonce(address);
        const pendingNonce = this.txMempool.accountPendingNonce.get(address) ?? nonce;
        return res.end(JSON.stringify({ address, nonce, pendingNonce }));
      }

      // Register an ed25519 signing public key for a wallet address.
      // Address must be cryptographically bound to the signing key; existing keys
      // can only be replaced with a signature from the current key.
      if (req.method === 'POST' && url.pathname === '/api/wallet/register-key') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const { address, signingPublicKey, encryptionPublicKey, mlkemPublicKey, proof, rotationProof } = JSON.parse(body);
            if (!address || !signingPublicKey || !proof) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'address, signingPublicKey, and proof required' }));
            }
            if (!Wallet.isAddressBoundToSigningKey(address, signingPublicKey)) {
              res.statusCode = 403;
              return res.end(JSON.stringify({ error: 'address does not match signing public key' }));
            }
            let wallet = this.walletManager.loadWallet(address);
            if (!wallet) {
              wallet = new Wallet({ address, privateKey: null, publicKey: null, createdAt: Date.now() });
            }
            if (wallet.signingPublicKey && wallet.signingPublicKey !== signingPublicKey) {
              const rotatePayload = JSON.stringify({
                action: 'rotate-key',
                address,
                newSigningPublicKey: signingPublicKey,
              });
              if (!rotationProof || !Wallet.verifySignature(wallet.signingPublicKey, rotatePayload, rotationProof)) {
                res.statusCode = 403;
                return res.end(JSON.stringify({ error: 'rotation requires signature from existing key' }));
              }
            } else if (!Wallet.verifySignature(signingPublicKey, address, proof)) {
              res.statusCode = 403;
              return res.end(JSON.stringify({ error: 'invalid proof' }));
            }
            wallet.signingPublicKey = signingPublicKey;
            // Register the wallet's X25519 encryption public key so miners can seal
            // public-job chat records to it. Authenticated by the same signing proof
            // above; it's a public value (32-byte raw, base64). Optional for back-compat.
            if (encryptionPublicKey && /^[A-Za-z0-9+/=]+$/.test(encryptionPublicKey) &&
                Buffer.from(encryptionPublicKey, 'base64').length === 32) {
              wallet.encryptionPublicKey = encryptionPublicKey;
            }
            // Optional ML-KEM-768 encapsulation key (raw 1184 bytes). With it,
            // miners seal this wallet's public chat as v2. Without it, v1.
            if (mlkemPublicKey && /^[A-Za-z0-9+/=]+$/.test(mlkemPublicKey) &&
                Buffer.from(mlkemPublicKey, 'base64').length === 1184) {
              wallet.mlkemPublicKey = mlkemPublicKey;
            }
            this.walletManager.saveWallet(wallet);
            return res.end(JSON.stringify({
              ok: true,
              encryptionPublicKey: wallet.encryptionPublicKey || null,
              mlkemPublicKey: wallet.mlkemPublicKey || null,
            }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Sign a job payment proof using THIS node's own wallet — for the common case
      // of a local UI (desktop/mobile chat) paying a job out of its own node's balance.
      // Localhost-only: this signs away DAI on request, so it must never be reachable
      // from outside the machine running the node.
      if (req.method === 'POST' && url.pathname === '/api/wallet/sign-job-payment') {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const { jobId, amount, currency = 'DAI' } = JSON.parse(body);
            if (!jobId || !(amount > 0)) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'jobId and amount (>0) are required' }));
            }
            const payCur = normalizeCurrency(currency);
            if (!isKnownAsset(payCur)) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: `Unknown currency "${currency}". See /api/assets.` }));
            }
            let wallet = this.identityWallet;
            if (wallet) wallet = this.walletManager.ensureCanonicalAddress(wallet);
            const requesterAddress = wallet?.address
              || Wallet.deriveAddressFromSigningKey(wallet?.signingPublicKey)
              || this.config.daiWallet
              || this.config.wallet;
            wallet = wallet || this.walletManager.resolveWallet(requesterAddress);
            if (!wallet) {
              res.statusCode = 404;
              return res.end(JSON.stringify({ error: 'local wallet not found' }));
            }
            const nonce = this.walletManager.getNonce(requesterAddress);
            const txHash = computeJobPaymentHash({
              jobId,
              requesterAddress,
              minerAddress: this.config.wallet,
              amount,
              nonce,
              currency: payCur,
            });
            const signed = wallet.signHybrid(txHash);
            return res.end(JSON.stringify({
              requesterAddress, amount, currency: payCur, txHash,
              signature: signed.signature,
              signingPublicKey: wallet.signingPublicKey,
              mldsaSignature: signed.mldsaSignature,
              mldsaPublicKey: signed.mldsaPublicKey,
            }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Sign a job rating with this node's wallet. Localhost only: the signed
      // bytes are the canonical feedback payload, not a spend.
      if (req.method === 'POST' && url.pathname === '/api/wallet/sign-feedback') {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const { jobId, stars } = JSON.parse(body);
            if (!jobId || !Number.isInteger(stars) || stars < 1 || stars > 5) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'jobId and stars (1-5) required' }));
            }
            const target = this._feedbackTarget(jobId);
            if (!target.minerAddress) {
              res.statusCode = 404;
              return res.end(JSON.stringify({
                error: target.pending ? 'job result has no worker yet' : 'local wallet not found',
              }));
            }
            const minerAddress = target.minerAddress;
            let wallet = this.identityWallet;
            if (wallet) wallet = this.walletManager.ensureCanonicalAddress(wallet);
            const requesterAddress = wallet?.address
              || Wallet.deriveAddressFromSigningKey(wallet?.signingPublicKey)
              || this.config.daiWallet
              || this.config.wallet;
            wallet = wallet || this.walletManager.resolveWallet(requesterAddress);
            if (!wallet?.sign || !wallet.signingPublicKey) {
              res.statusCode = 404;
              return res.end(JSON.stringify({ error: 'local wallet not found' }));
            }
            const penalty = penaltyForStars(stars);
            const bytes = feedbackSignBytes({ jobId, minerAddress, requesterAddress, stars, penalty });
            return res.end(JSON.stringify({
              jobId, minerAddress, requesterAddress, stars, penalty,
              ...(target.chatOnly ? { chatOnly: true } : {}),
              signature: wallet.sign(bytes),
              signingPublicKey: wallet.signingPublicKey,
            }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Allowances are local operator grants. A proxied loopback request is
      // not this machine: nginx makes every external socket look like 127.0.0.1.
      if (url.pathname === '/api/allowances' && (req.method === 'GET' || req.method === 'POST')) {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        if (req.method === 'GET') {
          try {
            return res.end(JSON.stringify({ allowances: this._allowances().list() }));
          } catch (e) {
            res.statusCode = 500;
            return res.end(JSON.stringify({ error: e.message }));
          }
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const signed = JSON.parse(body);
            const allowance = this._allowances().add(signed);
            return res.end(JSON.stringify({ ok: true, allowance }));
          } catch (e) {
            res.statusCode = e.status || 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      const allowanceRevoke = url.pathname.match(/^\/api\/allowances\/([a-f0-9]{64})\/revoke$/);
      if (req.method === 'POST' && allowanceRevoke) {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        const ok = this._allowances().revoke(allowanceRevoke[1]);
        if (!ok) {
          res.statusCode = 404;
          return res.end(JSON.stringify({ error: 'allowance not found' }));
        }
        return res.end(JSON.stringify({ ok: true }));
      }

      // Sign an allowance with this node's wallet. Does not store it.
      // The desktop shows the ATTENTION card, then posts the signed grant.
      if (req.method === 'POST' && url.pathname === '/api/wallet/sign-allowance') {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const input = JSON.parse(body || '{}');
            let wallet = this.identityWallet;
            if (wallet) wallet = this.walletManager.ensureCanonicalAddress(wallet);
            const grantor = wallet?.address
              || Wallet.deriveAddressFromSigningKey(wallet?.signingPublicKey)
              || this.config.daiWallet
              || this.config.wallet;
            wallet = wallet || this.walletManager.resolveWallet(grantor);
            if (!wallet?.signHybrid || !wallet.signingPublicKey) {
              res.statusCode = 404;
              return res.end(JSON.stringify({ error: 'local wallet not found' }));
            }
            const fields = { ...input, grantor: wallet.address };
            delete fields.signingPublicKey;
            delete fields.signature;
            delete fields.mldsaSignature;
            delete fields.mldsaPublicKey;
            if (fields.command) {
              const digest = stdioCommandDigest(fields.command, Array.isArray(fields.args) ? fields.args : []);
              const claimed = fields.resource?.digest;
              if (claimed && claimed !== digest) throw new AllowanceError('digest does not match the command');
              fields.resource = { kind: fields.resource?.kind || 'mcp', digest };
            }
            delete fields.command;
            delete fields.args;
            delete fields.autoSign;
            return res.end(JSON.stringify(signGrant(wallet, fields)));
          } catch (e) {
            res.statusCode = e.status || 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (url.pathname === '/api/wallet/transactions') {
        const address = url.searchParams.get('address');
        const limit = Math.min(500, Math.max(1, parseInt(url.searchParams.get('limit') || '50', 10) || 50));
        if (!address) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'address required' })); }

        // Read from the chain-derived index, not this node's own submissions.
        // A recipient never submits anything, so the old source could only ever
        // show a transfer to the sender — the receiving node reported an empty
        // history for a transfer already reflected in its balance.
        const mined = this.txIndex.forAddress(address, limit);

        // Anything still in the mempool is the local view by nature; surface it
        // as pending so a just-sent transfer does not vanish until it is mined.
        const pending = (this.txMempool?.getPending?.() || [])
          .filter(tx => tx.from === address || tx.to === address)
          .map(tx => ({
            id: tx.txHash || null, type: 'transfer', from: tx.from, to: tx.to,
            amount: tx.amount, fee: tx.fee || 0, currency: tx.currency || 'DAI',
            memo: tx.memo || '', ...(tx.openapi ? { openapi: tx.openapi } : {}),
            timestamp: tx.timestamp, blockHeight: null, status: 'pending',
          }));

        return res.end(JSON.stringify({ address, transactions: [...pending, ...mined] }));
      }

      // GET /api/tx/<id> — one transaction by hash, straight from the index.
      // Coinbase credits have no hash, so they carry a synthetic stable id.
      //
      // /api/tx/ is a shared namespace: /api/tx/pending and /api/tx/submit are
      // named routes defined further down. A bare id pattern matches those too,
      // and because this handler runs first it silently swallowed
      // GET /api/tx/pending. Reserved names are excluded so the named routes
      // keep winning; add to this set when adding another /api/tx/<name> route.
      const TX_RESERVED = new Set(['pending', 'submit']);
      const txLookup = url.pathname.match(/^\/api\/tx\/([A-Za-z0-9_-]{1,128})$/);
      if (req.method === 'GET' && txLookup && !TX_RESERVED.has(txLookup[1])) {
        const entry = this.txIndex.get(txLookup[1]);
        if (!entry) {
          const pending = (this.txMempool?.getPending?.() || []).find(t => t.txHash === txLookup[1]);
          if (!pending) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'transaction not found' })); }
          return res.end(JSON.stringify({
            id: pending.txHash, type: 'transfer', from: pending.from, to: pending.to,
            amount: pending.amount, fee: pending.fee || 0, currency: pending.currency || 'DAI',
            memo: pending.memo || '', ...(pending.openapi ? { openapi: pending.openapi } : {}),
            timestamp: pending.timestamp, blockHeight: null, status: 'pending',
          }));
        }
        return res.end(JSON.stringify(entry));
      }

      if (req.method === 'GET' && url.pathname === '/api/tx-stats') {
        return res.end(JSON.stringify(this.txIndex.stats()));
      }

      // Public job history for a wallet (chain + local cache)
      if (url.pathname === '/api/wallet/jobs') {
        const address = url.searchParams.get('address');
        const limit = parseInt(url.searchParams.get('limit') || '20', 10);
        if (!address) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'address required' })); }
        const ctx = this._getWalletJobContext(address, limit);
        return res.end(JSON.stringify({ address, ...ctx }));
      }

      // Balance journal history for the sidebar transaction feed
      if (url.pathname === '/api/wallet/history') {
        const address = url.searchParams.get('address') || (this.config.daiWallet || this.config.wallet);
        const limit   = parseInt(url.searchParams.get('limit') || '30', 10);
        const entries = (this.balanceJournal?._entries || [])
          .filter(e => !address || e.address === address)
          .slice(-limit)
          .reverse()
          .map(e => ({
            height:    e.height,
            delta:     e.delta,
            txHash:    e.txHash,
            ts:        e.ts,
            label:     e.delta > 0 ? (e.txHash?.startsWith('reward-') || e.txHash?.startsWith('coinbase') ? 'Mining reward' : 'Received') : 'Sent',
          }));
        return res.end(JSON.stringify({ address, entries }));
      }

      // Send endpoint — builds, signs, and submits a proper on-chain DAITransaction.
      // For local wallets (created by this node) the signing key is on disk; for external
      // wallets that registered a key via /api/wallet/register-key this also works.
      // POST /api/wallet/rebuild — recompute wallet balances from the canonical chain.
      // Called by the mobile wallet's "Rebuild" action. The replay is expensive
      // (30-120s over 50k blocks) so it runs async and is rate-limited globally.
      if (req.method === 'POST' && url.pathname === '/api/wallet/rebuild') {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        const now = Date.now();
        const COOLDOWN_MS = 10 * 60 * 1000;
        if (this._lastBalanceRebuildAt && now - this._lastBalanceRebuildAt < COOLDOWN_MS) {
          res.statusCode = 429;
          return res.end(JSON.stringify({
            error: 'rebuild cooldown active',
            retryAfterMs: COOLDOWN_MS - (now - this._lastBalanceRebuildAt),
          }));
        }
        this._lastBalanceRebuildAt = now;
        this._rebuildBalancesFromChain().catch(e => console.warn('[DAI-Miner] API-triggered balance rebuild failed:', e.message));
        res.statusCode = 202;
        return res.end(JSON.stringify({ ok: true, status: 'rebuilding' }));
      }

      if (req.method === 'GET' && url.pathname === '/api/chain/supply-audit') {
        try {
          const audit = this._supplyAudit();
          return res.end(JSON.stringify(audit));
        } catch (e) {
          res.statusCode = 500;
          return res.end(JSON.stringify({ error: e.message }));
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/wallet/send') {
        // Localhost-only: this endpoint signs with private keys held on this node's
        // disk, so a remote caller could drain any locally-created wallet. External
        // clients must build + sign their own tx and POST it to /api/tx/submit.
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost. Sign your transaction client-side and use /api/tx/submit.' }));
        }
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const { from, to, amount, fee = 0, memo = '', currency = 'DAI', idempotencyKey, openapi } = JSON.parse(body);
            const instruction = normalizeOpenapiInstruction(openapi);
            const instructionKey = instruction ? canonicalize(instruction) : '';
            const cur = normalizeCurrency(currency);
            if (!isKnownAsset(cur)) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: `Unknown currency "${currency}". See /api/assets.` }));
            }
            // Display → raw units at the asset's own decimals (DAI ×1e9, stables ×100)
            const amt = Math.round(parseFloat(amount) * 10 ** decimalsOf(cur));

            if (!from || !to || !amt || amt <= 0) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'Invalid parameters' }));
            }

            // Idempotency — a retried send (client timed out but the tx was actually
            // accepted) must not create a SECOND transfer with the next nonce.
            //  1) explicit idempotencyKey: return the same result for ~10 min.
            //  2) no key: if an identical (from,to,amount,memo,openapi) tx is already pending
            //     in the mempool, return it instead of building a new one. This is
            //     exactly the retry-while-pending case; intentional repeats after the
            //     first mines are still allowed (nothing pending to match).
            if (!this._recentSends) this._recentSends = new Map();
            const _now = Date.now();
            for (const [k, v] of this._recentSends) if (_now - v.at > 10 * 60 * 1000) this._recentSends.delete(k);
            if (idempotencyKey) {
              const prev = this._recentSends.get(`k:${idempotencyKey}`);
              if (prev) {
                return res.end(JSON.stringify({ success: true, txHash: prev.txHash, status: 'pending', idempotent: true, message: 'Duplicate send suppressed (idempotency key)' }));
              }
            } else {
              const dup = this.txMempool.getPending(1000).find(t =>
                t.from === from && t.to === to && t.amount === amt && (t.memo || '') === (memo || '') &&
                (t.openapi ? canonicalize(t.openapi) : '') === instructionKey &&
                (t.currency || 'DAI') === cur);
              if (dup) {
                return res.end(JSON.stringify({ success: true, txHash: dup.txHash, status: 'pending', idempotent: true, message: 'Identical transfer already pending — not resent' }));
              }
            }

            const senderWallet = this.walletManager.loadWallet(from);
            if (!senderWallet?.signingPublicKey || !senderWallet?.signingPrivateKey) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'Sender wallet has no signing key on this node. Use /api/wallet/register-key first.' }));
            }

            const confirmedNonce = this._confirmedNonce(from);
            const pendingNonce   = this.txMempool.accountPendingNonce.get(from) ?? confirmedNonce;
            const nonce = pendingNonce + 1;
            const tx = new DAITransaction({ from, to, amount: amt, fee, nonce, memo, openapi: instruction, currency: cur });
            tx.sign(senderWallet);

            const submitResult = this.txMempool.submit(tx);
            if (submitResult !== true) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: submitResult.error || 'Transaction rejected by mempool' }));
            }

            // Remember this send so a retried request returns the same tx.
            if (idempotencyKey) this._recentSends.set(`k:${idempotencyKey}`, { txHash: tx.txHash, at: _now });

            // Gossip to peers so all miners can include it
            this.gossip.publish('new-tx', tx.toJSON()).catch(() => {});

            // Also relay directly to bootnodes — gossip peer records use "localhost"
            // (no DAI_PUBLIC_HOST set), so P2P gossip stays local. Direct bootnode
            // relay ensures active miners on the public network see the tx.
            const txJSON = tx.toJSON();
            for (const bootnode of (this.config.bootnodes || [])) {
              fetch(`${bootnode}/api/tx/submit`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(txJSON),
                signal: AbortSignal.timeout(5000),
              }).catch(() => {});
            }

            return res.end(JSON.stringify({ success: true, txHash: tx.txHash, status: 'pending', message: 'Transaction submitted to mempool' }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // === Job endpoints: "search -> check status -> verdict/profile/evidence" ===
      // These are available on *every* dai-miner node. Frontend (or any client) can
      // discover nodes via bootnode /peers then talk directly to e.g. http://<host>:<walletApiPort>/job
      // for a self-contained verdict flow without going through central checker.

      const isJobPost = req.method === 'POST' && (url.pathname === '/job' || url.pathname === '/search' || url.pathname === '/verdict');
      if (isJobPost || (req.method === 'POST' && url.pathname === '/test/job')) {
        let body = '';
        req.on('data', chunk => body += chunk);
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body);
            const { paymentTx, ...rawJob } = parsed;
            const jobId = rawJob.id || (url.pathname === '/test/job' ? `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : `job-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
            // A job relayed from a peer miner (geo/competition fan-out) already had its fee
            // verified + escrowed by the node that first received it from the client — that
            // node's payment proof is bound to *its* minerAddress, so it can't be re-verified
            // here. Trust the upstream node and skip straight to the legacy escrow bookkeeping —
            // but ONLY when the request actually arrived from a known peer's IP. `_relayed` is
            // a field in the client-supplied JSON body; without this check any external caller
            // could set it themselves and skip payment verification entirely.
            const remoteIp = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
            const relayPeer = this.peers.find(p => p.host === remoteIp);
            const relayPayload = rawJob._relayPayload;
            const relayProofOk = relayPeer?.signingPublicKey && rawJob._relayProof && relayPayload &&
              relayPayload.jobId === jobId &&
              Wallet.verifySignature(relayPeer.signingPublicKey, JSON.stringify(relayPayload), rawJob._relayProof);
            const trustedRelay = rawJob._relayed === true && !!relayPeer && relayProofOk;

            // An identity scan is paid compute with skillId dai_identity.
            // A skill is a compute subprocess: type becomes compute, skillId stays.
            const drafted = {
              originCountry: rawJob.originCountry || rawJob.originRegion,
              source: 'api', // marks as local UI job — skip network slashing
              ...rawJob,
              id: jobId, // always wins over rawJob.id (same value when caller supplied one)
            };
            if (!drafted.payload && drafted.address) drafted.payload = { address: drafted.address };
            let job;
            try {
              job = prepareJob(drafted);
            } catch (e) {
              if (e instanceof BadIdentityJob || e?.code === 'BAD_IDENTITY_JOB') {
                res.statusCode = 400;
                return res.end(JSON.stringify({ error: e.message, code: 'BAD_IDENTITY_JOB' }));
              }
              throw e;
            }

            // Reject a bad output cap or an oversized context before any debit.
            // A 400 after escrow would take the fee and then drop the job.
            const maxOutField = readMaxOutputTokens(job);
            if (maxOutField && maxOutField.invalid) {
              res.statusCode = 400;
              return res.end(JSON.stringify({
                error: `maxOutputTokens must be an integer 1..${GAS.OUTPUT_HARD_MAX}`,
                code: 'invalid_field',
                param: 'maxOutputTokens',
              }));
            }
            const ctxErr = contextTokensError(job.contextTokens ?? job.payload?.contextTokens);
            if (ctxErr) {
              res.statusCode = ctxErr.status;
              return res.end(JSON.stringify({ error: ctxErr.error, code: ctxErr.code, contextTokens: ctxErr.contextTokens }));
            }

            const feeRequired = FEE_REQUIRED_JOB_TYPES.has(job.type) && !trustedRelay;

            // Fee-required jobs (compute, including an identity scan and a skill
            // subprocess) must have a non-zero budget and a signed payment.
            if (feeRequired && !(job.maxBudget > 0)) {
              res.statusCode = 402;
              return res.end(JSON.stringify({
                error: `${job.type} jobs require a fee (maxBudget > 0) paid in DAI.`,
                code: 'FEE_REQUIRED',
              }));
            }

            // Wallet chat posts a compute job with no model field. Use this
            // node's configured chat model so that client keeps working.
            if (job.type === 'compute' && !job.skillId && !job.model) {
              job.model = this.config.model || 'qwen3-1.7b';
            }

            // Use maxBudget as fee when no explicit fee provided (budget slider → job priority)
            if (!job.fee) job.fee = job.maxBudget || 10_000_000;

            // Fee currency — DAI by default; any registered stablecoin accepted.
            // The miner receives EXACTLY the currency paid (no conversion).
            job.currency = normalizeCurrency(job.currency);
            if (!isKnownAsset(job.currency)) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: `Unknown fee currency "${job.currency}". See /api/assets.`, code: 'UNKNOWN_CURRENCY' }));
            }

            if (feeRequired) {
              // Fee floor: the escrowed budget must cover at least the AI tokens this job
              // will use, priced per currency (config.gasPrices overridable). A job can
              // never be settled for less than the tokens it consumes.
              const minTokens = estimateTokens(0, job.payload?.address);
              // Priced off the live P2P book; forex only if nobody quotes it.
              // The floor is the anchor: a job can never settle for less than
              // the AI tokens it consumes, which is `minTokens` μDAI.
              const quote = job.currency === 'DAI'
                ? { raw: Math.max(1, Math.ceil(minTokens * (this.config.gasPrice || GAS.DEFAULT_GAS_PRICE))) }
                : feeForLive(minTokens, job.currency, { orderStore: this.p2pOrderStore, config: this.config });
              if (quote.unavailable) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: quote.message, currency: quote.currency, pairUnavailable: true }));
              }
              const minFee = quote.raw;
              const gasPrice = this.config.gasPrice || GAS.DEFAULT_GAS_PRICE;
              if (job.maxBudget < minFee) {
                res.statusCode = 402;
                return res.end(JSON.stringify({
                  error: `maxBudget (${job.maxBudget} raw ${job.currency}) is below the minimum compute cost of ${minFee} (~${minTokens} tokens at ${gasPrice}/token).`,
                  code: 'FEE_TOO_LOW', minFee, minTokens, gasPrice, currency: job.currency,
                }));
              }
              // Strict path: the fee MUST be backed by a valid Ed25519 signature from a
              // registered signing key, over a hash bound to this exact jobId + miner +
              // amount + nonce. There is no "unverified" fallback here — the job is
              // rejected outright (never recorded, never run) if this fails.
              if (!job.requesterAddress) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: 'requesterAddress is required when a fee is required' }));
              }
              const senderWallet = this.walletManager.loadWallet(job.requesterAddress);
              if (!senderWallet?.signingPublicKey) {
                res.statusCode = 403;
                return res.end(JSON.stringify({
                  error: 'No signing key registered for requesterAddress. Call /api/wallet/register-key first.',
                  code: 'NO_SIGNING_KEY',
                }));
              }
              if (!paymentTx?.signature) {
                res.statusCode = 402;
                return res.end(JSON.stringify({
                  error: 'A signed fee payment (paymentTx.signature) is required for this job.',
                  code: 'PAYMENT_PROOF_REQUIRED',
                }));
              }
              const nonce = this.walletManager.getNonce(job.requesterAddress);
              const expectedHash = computeJobPaymentHash({
                jobId:             job.id,
                requesterAddress:  job.requesterAddress,
                minerAddress:      this.config.wallet,
                amount:            job.maxBudget,
                nonce,
                currency:          job.currency,
              });
              if (paymentTx.txHash !== expectedHash) {
                res.statusCode = 403;
                return res.end(JSON.stringify({
                  error: 'Payment proof does not match this job (jobId, amount, miner, or nonce mismatch).',
                  code: 'PAYMENT_PROOF_MISMATCH',
                }));
              }
              const payWhy = Wallet.authorizeSignature(
                senderWallet.signingPublicKey, expectedHash, paymentTx.signature,
                paymentTx.mldsaPublicKey, paymentTx.mldsaSignature,
                this.txLedger?.mldsaKeys?.get(job.requesterAddress) || null,
              );
              if (payWhy) {
                res.statusCode = 403;
                return res.end(JSON.stringify({ error: 'Invalid payment signature', code: 'INVALID_PAYMENT_SIGNATURE' }));
              }

              // Atomic nonce-checked debit — fails (and the job is rejected) if the proof
              // was already spent, the nonce is stale, or the balance is insufficient.
              const escrowTransition = this._buildEscrowTransition(job, expectedHash, false, nonce);
              const applied = await this._applyEscrow(escrowTransition);
              if (applied !== true) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: applied || 'Payment failed', code: 'PAYMENT_FAILED' }));
              }
              this.pendingBrainTransitions.push(escrowTransition);
              job._paymentTxHash = expectedHash;
              job._unverified    = false;
              job._escrowApplied = true;
            } else if (job.requesterAddress && job.maxBudget > 0) {
              // Optional fee on a verdict job still cannot debit without a
              // verified signature — the old "unverified" path let anyone who
              // could reach this endpoint spend another address's balance.
              const senderWallet = this.walletManager.loadWallet(job.requesterAddress);
              if (!senderWallet?.signingPublicKey || !paymentTx?.signature || !paymentTx?.txHash) {
                res.statusCode = 402;
                return res.end(JSON.stringify({
                  error: 'A signed fee payment is required to escrow a budget.',
                  code: 'PAYMENT_PROOF_REQUIRED',
                }));
              }
              const payWhy = Wallet.authorizeSignature(
                senderWallet.signingPublicKey, paymentTx.txHash, paymentTx.signature,
                paymentTx.mldsaPublicKey, paymentTx.mldsaSignature,
                this.txLedger?.mldsaKeys?.get(job.requesterAddress) || null,
              );
              if (payWhy) {
                res.statusCode = 403;
                return res.end(JSON.stringify({ error: 'Invalid payment signature' }));
              }
              const balance = this._confirmedBalance(job.requesterAddress, job.currency || 'DAI');
              if (balance < job.maxBudget) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: 'Insufficient balance', balance, required: job.maxBudget, currency: job.currency || 'DAI' }));
              }
              job._paymentTxHash = paymentTx.txHash;
              job._unverified    = false;
            }

            // Chain detection is for identity scans only. A compute job may carry
            // an address field without being an identity scan.
            if (isIdentityScanJob(job) && job.payload?.address) {
              const queryLooksLikeAddress = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|(bc1|[13])[a-zA-HJ-NP-Z0-9]{25,87}|(EQ|UQ)[A-Za-z0-9+/=_-]{46}|dai[0-9a-f]{40})$/i.test(job.payload.address.trim());
              const queryLooksLikeDomain = /^[a-zA-Z0-9_-]+\.[a-zA-Z0-9]+$/.test(job.payload.address.trim()) && !queryLooksLikeAddress;

              // Auto-detect chain type from address format if no chainFilter was specified.
              if (!job.payload.chainFilter && queryLooksLikeAddress) {
                const addr = job.payload.address.trim();
                if (/^0x[0-9a-fA-F]{40}$/.test(addr)) job.payload.chainFilter = 'evm';
                else if (/^(1|3)[a-km-zA-HJ-NP-Z1-9]{24,33}$/.test(addr) || /^bc1[a-z0-9]{6,87}$/.test(addr)) job.payload.chainFilter = 'bitcoin';
                else if (/^(EQ|UQ)[A-Za-z0-9+/=_-]{46}$/.test(addr)) job.payload.chainFilter = 'ton';
                else if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(addr)) job.payload.chainFilter = 'solana';
              }
            }

            console.log(`[DAI-Miner] Received job via ${url.pathname}: ${job.id} (${job.type}) for ${job.payload?.address || job.skillId || 'skill-job'}` + (job.payload?.chainFilter ? ` [chain:${job.payload.chainFilter}]` : ''));

            // Record for status polling immediately (non-blocking)
            this._recordJob(job);

            // Commit job submission to chain so all nodes have the full job history.
            // Public jobs seal the prompt to the requester's key so the chain holds no
            // cleartext; local/private jobs keep a cleartext preview for search.
            const { encrypt: encJob, encPub: jobEncPub, mlkemPub: jobMlkem } = this._chatVisibility(job);
            const jobPrompt = job.payload?.prompt || job.payload?.message || job.payload?.question || '';
            const jobSubmittedTransition = {
              type: 'job-submitted',
              jobId: job.id,
              jobType: job.type,
              address: job.payload?.address || null,
              skillId: job.skillId || null,
              requesterAddress: job.requesterAddress || null,
              maxBudget: job.maxBudget || 0,
              promptPreview: encJob ? null : promptPreviewFromJob(job),
              promptCipher:  encJob && jobPrompt ? sealChat(jobEncPub, String(jobPrompt), jobMlkem) : null,
              encrypted:     encJob,
              model: job.model || null,
              dataset: job.dataset || job.datasetId || null,
              timestamp: Date.now(),
            };
            this.pendingBrainTransitions.push(jobSubmittedTransition);
            this._gossipedJobTransitions.add(`${job.id}:job-submitted`);
            // Gossip the transition so any node that wins the next block can include it
            this.gossip.publish('job-transition', jobSubmittedTransition).catch(() => {});

            // Emit escrow transition if this is a paid job (fee-required job types already
            // applied + gossiped their escrow transition above, gated on a verified payment).
            if (job.requesterAddress && job.maxBudget > 0 && !job._escrowApplied) {
              const escrowTransition = this._buildEscrowTransition(job, job._paymentTxHash, job._unverified);
              this.pendingBrainTransitions.push(escrowTransition);
              await this._applyEscrow(escrowTransition);
            }

            // Respond fast with jobId + poll urls (key for "check job status" flow)
            const base = `http://${req.headers.host}`;
            const resp = {
              accepted: true,
              jobId: job.id,
              status: 'queued',
              statusUrl: `${base}/job/${job.id}/status`,
              resultUrl: `${base}/job/${job.id}/result`,
              message: 'Job accepted. Poll status or result URL.',
            };

            // Broadcast all jobs to the network so miners can compete for compute.
            this.gossip.publish('new-job', job).catch(() => {});

            // Relay to peer miners via HTTP (gossip is in-process only, not P2P).
            // Skip when this job was already forwarded from a peer (_relayed flag)
            // to prevent relay loops.
            if (!job._relayed) {
              this._relayJobToPeers(job).catch(() => {});
            }

            // Enqueue — runs immediately if idle, queues otherwise
            this._enqueueJob(job);

            // Also support legacy /test/job callers by including the old fields
            if (url.pathname === '/test/job') {
              resp.message = 'Job submitted. Use /job/' + job.id + '/result (or check logs).';
            }

            return res.end(JSON.stringify(resp));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // GET job status + result (the "check job status -> verdict" part)
      if (req.method === 'GET' && url.pathname.startsWith('/job/')) {
        const parts = url.pathname.split('/').filter(Boolean); // ['job', id, 'status'|'result' ?]
        const jobId = parts[1];
        const action = parts[2] || 'status';
        const rec = this._getJobRecord(jobId);

        if (!rec) {
          // Fallback: check submissionHistory for legacy test jobs (summary only)
          const hist = (this.submissionHistory || []).find(h => h.requestId === jobId);
          if (hist) {
            return res.end(JSON.stringify({
              jobId,
              status: hist.isValid ? 'done' : 'error',
              isValid: hist.isValid,
              realDAIUsed: hist.realDAIUsed,
              signalsEvaluated: hist.signalsEvaluated,
              liveCount: hist.liveCount,
              note: 'limited info from legacy history; full result may be in chain or logs'
            }));
          }
          // Board jobs never land in this process's map. The bootnode queue and,
          // once included, the chain are the records /job/:id has to read.
          this._lookupExternalJob(jobId).then(found => {
            if (!found) {
              res.statusCode = 404;
              return res.end(JSON.stringify({ error: 'job not found', jobId }));
            }
            if (action === 'status') return res.end(JSON.stringify(found.statusBody));
            if (action === 'result') {
              if (!found.resultBody) {
                res.statusCode = 202;
                return res.end(JSON.stringify({
                  jobId,
                  status: found.statusBody.status,
                  message: 'not ready yet',
                  poll: `/job/${jobId}/status`,
                }));
              }
              return res.end(JSON.stringify(found.resultBody));
            }
            res.statusCode = 404;
            return res.end(JSON.stringify({ error: 'unknown job action', jobId, action }));
          }).catch(() => {
            res.statusCode = 404;
            return res.end(JSON.stringify({ error: 'job not found', jobId }));
          });
          return;
        }

        if (action === 'status') {
          return res.end(JSON.stringify({
            jobId: rec.id,
            status: rec.status,
            createdAt: rec.createdAt,
            updatedAt: rec.updatedAt,
            address: rec.job?.payload?.address,
            error: rec.error || undefined,
          }));
        }

        if (action === 'result') {
          // Audit-rejected jobs are done but have no ScanResult — return rejection details directly
          if (rec.status === 'done' && rec.rejected) {
            return res.end(JSON.stringify({
              jobId: rec.id,
              status: 'done',
              verdict: 'REJECTED',
              rejected: true,
              reason: rec.reason || 'Dangerous code detected',
              issues: rec.issues || [],
            }));
          }
          if (rec.status !== 'done' || !rec.result) {
            // A failed job used to answer "not ready yet", so the chat bubble
            // read "Compute job failed (not ready yet)" and hid the QVAC error.
            const pendingBody = () => {
              const failed = rec.status === 'error' || rec.status === 'ignored';
              const reason = rec.error || rec.reason || null;
              return {
                jobId: rec.id,
                status: rec.status,
                message: failed ? (reason || rec.status) : 'not ready yet',
                ...(failed && reason ? { error: reason } : {}),
                ...(failed ? {} : { poll: `/job/${jobId}/status` }),
              };
            };
            // Check if a peer miner has already computed this job
            this._fetchJobResultFromPeers(jobId).then(peerResult => {
              if (peerResult) {
                rec.result = peerResult;
                if (peerResult.receipt) rec.receipt = peerResult.receipt;
                rec.status = 'done';
                rec.updatedAt = Date.now();
                res.end(JSON.stringify({ jobId, ...peerResult, receipt: rec.receipt || null, _fromPeer: true }));
              } else {
                res.statusCode = 202;
                res.end(JSON.stringify(pendingBody()));
              }
            }).catch(() => {
              res.statusCode = 202;
              res.end(JSON.stringify(pendingBody()));
            });
            return;
          }
          const r = rec.result; // ScanResult
          // A paid public-compute reply is sealed to the requester's key on the wire
          // (profile.replyCipher, computeOutput: null) so no third-party miner or the
          // chain ever sees cleartext. This endpoint is loopback-only and, when this
          // node IS the requester (it pays itself), it already holds that private key
          // — so decrypt here for the local UI rather than leaving it ciphertext-only.
          let profile = r.profile || null;
          if (profile?.encrypted && profile?.replyCipher && !profile?.computeOutput) {
            const decryptKey = this._encKeyFor(rec.job?.requesterAddress);
            const plaintext = decryptKey ? extractReplyText({ profile }, decryptKey) : '';
            if (plaintext) profile = { ...profile, computeOutput: plaintext };
          }
          profile = presentProfile(jobPrompt(rec.job), profile);
          // Return shape friendly for frontends: verdict + profile + evidence (signals etc)
          return res.end(JSON.stringify({
            jobId: rec.id,
            address: r.address,
            verdict: r.verdict,
            confidence: r.confidence,
            reasoning: r.reasoning,
            profile,
            farcasterData: r.profile?.farcasterData || null,
            paragraphData: r.profile?.paragraphData || null,
            zoraData:      r.profile?.zoraData      || null,
            evidence: {
              signalsUsed: r.signalsUsed,
              methodsHash: r.methodsHash,
              methodsCount: r.methodsCount,
              computationTimeMs: r.computationTimeMs,
              realDAIUsed: r.realDAIUsed,
              modelUsed: r.modelUsed,
              isValidWork: r.isValidWork,
            },
            minerWallet: r.minerWallet,
            deliveredAt: r.deliveredAt,
            receipt: rec.receipt || null,
          }));
        }

        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'unknown job action', jobId, action }));
      }

      // Optional: list recent jobs on this node (useful for debug / frontend)
      if (req.method === 'GET' && url.pathname === '/jobs') {
        const list = this.jobResults ? Array.from(this.jobResults.values()).slice(-50).map(r => ({
          jobId: r.id,
          status: r.status,
          address: r.job?.payload?.address,
          verdict: r.result?.verdict || null,
          createdAt: r.createdAt,
        })) : [];
        return res.end(JSON.stringify({ jobs: list, count: list.length }));
      }

      // ── Job Feedback endpoints ────────────────────────────────────────────────
      if (req.method === 'POST' && url.pathname.match(/^\/api\/jobs\/[^/]+\/feedback$/)) {
        const jobId = url.pathname.split('/')[3];
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const { stars, comment, requesterAddress, signature, signingPublicKey, prompt, reply, stepId } = JSON.parse(body);

            if (!jobId || !Number.isInteger(stars) || stars < 1 || stars > 5) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'jobId and stars (1-5) required' }));
            }
            const rating = stars >= 4 ? 'positive' : stars <= 2 ? 'negative' : 'neutral';
            const rec = this._getJobRecord(jobId);
            const target = this._feedbackTarget(jobId);
            // A chat reply has no chain worker. Only this machine may record it,
            // and it teaches the brain without a reputation transition.
            if (!target.minerAddress || (target.chatOnly && !isTrulyLocalRequest(req))) {
              res.statusCode = 404;
              return res.end(JSON.stringify({
                error: target.pending || target.chatOnly
                  ? 'job result has no worker yet'
                  : 'local wallet not found',
              }));
            }
            const minerAddress = target.minerAddress;
            if (!requesterAddress) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'requesterAddress required' }));
            }
            if (comment && comment.length > FEEDBACK_COMMENT_MAX) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: `comment exceeds ${FEEDBACK_COMMENT_MAX} chars` }));
            }
            if (!signature || !signingPublicKey) {
              res.statusCode = 401;
              return res.end(JSON.stringify({ error: 'feedback signature required' }));
            }
            if (this._feedbackAlreadyQueued(jobId)) {
              res.statusCode = 409;
              return res.end(JSON.stringify({ error: 'feedback already recorded for this job' }));
            }
            const penalty = penaltyForStars(stars);
            const nextHeight = Math.max(0, this._chainTipHeight()) + 1;
            const previous = this._reputationScore(minerAddress, nextHeight);
            const transition = {
              type:             'job-feedback',
              jobId,
              jobTxHash:        rec?.job?.paymentTxHash || rec?.job?._paymentTxHash || null,
              minerAddress,
              requesterAddress,
              originalVerdict:  rec?.result?.verdict || null,
              stars,
              rating,
              penalty,
              reputationAfter:  Math.max(REPUTATION_FLOOR, previous - penalty),
              comment:          (comment || '').slice(0, FEEDBACK_COMMENT_MAX),
              timestamp:        Date.now(),
              signature,
              signingPublicKey,
            };
            const signed = verifyFeedbackSignature(transition);
            if (!signed.ok) {
              res.statusCode = 401;
              return res.end(JSON.stringify({ error: signed.reason }));
            }
            const stepError = receiptStepError(rec?.receipt, stepId);
            if (stepError) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: stepError }));
            }
            if (stepId != null && String(stepId).trim()) transition.stepId = String(stepId).trim();
            feedbackStore.apply(transition);
            if (!target.chatOnly) {
              this.pendingBrainTransitions.push(transition);
              this._persistPendingTransitions();
              this.gossip.publish('job-feedback', transition).catch(() => {});
            }
            res.end(JSON.stringify({
              ok: true, jobId, rating, stars, penalty,
              ...(target.chatOnly ? { chatOnly: true } : { reputationAfter: transition.reputationAfter }),
              minerAddress,
              stepId: transition.stepId || null,
            }));

            // Fire-and-forget: update brain weights so star ratings actually teach the LLM.
            // Neutral (3★) carries no clear correction signal — skip the brain update for it.
            const scannedAddress = rec?.job?.payload?.address || rec?.result?.address;
            const fbAiVerdict    = transition.originalVerdict;

            // Chat/compute answers carry no signals to reweight — the lesson is the
            // comment itself, distilled into the brain state and replayed into later
            // system prompts by recentFeedbackGuidance().
            if (!(scannedAddress && fbAiVerdict)) {
              getBrain().then(b => {
                if (!b?.onChatFeedback) return;
                return b.onChatFeedback({
                  jobId,
                  stars:   transition.stars,
                  comment: transition.comment,
                  prompt:  rec?.job?.payload?.prompt || rec?.job?.payload?.message || prompt || '',
                  reply:   rec?.result?.reply || rec?.result?.message || reply || rec?.result?.profile?.computeOutput || '',
                  stepId:  transition.stepId || '',
                });
              }).catch(e => console.warn('[DAI-Miner] Brain chat-feedback failed:', e.message));
            }

            if (scannedAddress && fbAiVerdict && rating !== 'neutral') {
              const fbCorrection = rating === 'negative'
                ? (fbAiVerdict === 'HUMAN' ? 'AI' : 'HUMAN')
                : fbAiVerdict; // positive = user agrees; records dataset without changing weights
              const fbSignals = Array.isArray(rec?.result?.signalsUsed) ? rec.result.signalsUsed : [];
              getBrain().then(b => {
                if (!b?.onVerdictFeedback) return;
                return b.onVerdictFeedback(scannedAddress, fbAiVerdict, fbCorrection, transition.comment, fbSignals);
              }).then(() => {
                if (!this.brainSync) this._initBrainSync();
                if (this.brainSync) {
                  this.brainSync.publishFeedback(
                    { address: scannedAddress, aiVerdict: fbAiVerdict, correction: fbCorrection, comment: transition.comment, signals: fbSignals },
                    this.peers, this.config.bootnodes
                  ).catch(() => {});
                }
              }).catch(e => console.warn('[DAI-Miner] Brain update from job feedback failed:', e.message));
            }
            return;
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (req.method === 'GET' && url.pathname.match(/^\/api\/jobs\/[^/]+\/feedback$/)) {
        const jobId = url.pathname.split('/')[3];
        const fb = feedbackStore.getByJob(jobId);
        if (!fb) {
          res.statusCode = 404;
          return res.end(JSON.stringify({ error: 'no feedback for this job' }));
        }
        return res.end(JSON.stringify(fb));
      }

      if (req.method === 'GET' && url.pathname.match(/^\/api\/miners\/[^/]+\/reputation$/)) {
        const minerAddr = url.pathname.split('/')[3];
        return res.end(JSON.stringify({ minerAddress: minerAddr, ...feedbackStore.getReputation(minerAddr) }));
      }

      // Lightweight node info (so frontends can introspect a chosen node)
      if (req.method === 'GET' && (url.pathname === '/status' || url.pathname === '/node')) {
        (async () => {
          const s = typeof this.getStatus === 'function' ? this.getStatus() : {};
          const active = this.jobResults ? Array.from(this.jobResults.values()).filter(r => ['queued','computing'].includes(r.status)).length : 0;
          const brainDataDirForStatus = getBrainDataDir();
          const installedHfDatasets = brainDataDirForStatus
            ? hfDatasetManager.listInstalled(brainDataDirForStatus).map(m => m.id)
            : [];
          // Generation models (text-to-image/video/audio) this node declares it
          // can run — lets the hf-model task-cascade step (see task-cascade.js)
          // point at a peer that already has one instead of only ever saying
          // "go install this yourself" (see hf-model-manager.js for why this is
          // a declared capability, not an auto-downloaded one).
          const installedHfModels = brainDataDirForStatus
            ? hfModelManager.listInstalled(brainDataDirForStatus).map(m => m.id)
            : [];
          // Non-chat engines this node has installed (currently just the Phase 1
          // embeddings/decisions pilot) — lets a peer relay a request here instead
          // of blindly broadcasting, or a caller skip a node that can't help at
          // all (see _relayToPeerForEmbedding / _peersWithStatus).
          let capabilities = [];
          let capabilityModels = [];
          try {
            const qvac = await getQvacModels();
            const installed = qvac ? (await qvac.listModels()).filter(m => (m.type || 'llm') !== 'llm' && m.installed) : [];
            capabilities = [...new Set(installed.map(m => m.type))];
            capabilityModels = installed.map(m => m.name);
          } catch { /* QVAC unavailable — report no extra capabilities rather than fail /status */ }
          // Skills this node will actually run — lets _relayToPeerForSkill target
          // a peer that has it instead of dropping a job the requester needed.
          let enabledSkillIds = [];
          try {
            enabledSkillIds = skillsManager.getAllSkills().map(sk => sk.id).filter(id => this.isSkillEnabled(id));
          } catch { /* skills unavailable — report none rather than fail /status */ }
          res.end(JSON.stringify({
            ...s,
            activeJobs: active,
            walletApiPort: port,
            version: 'dai-miner-network',
            installedHfDatasets,
            servedDatasets: brainDataDirForStatus ? servedDatasets(brainDataDirForStatus) : [],
            installedHfModels,
            capabilities,
            capabilityModels,
            enabledSkillIds,
          }));
        })();
        return;
      }

      // ── Push notifications ────────────────────────────────────────────────────
      if (req.method === 'POST' && url.pathname === '/api/push/register') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const { address, token, platform } = JSON.parse(body);
            if (!address || !token) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'address and token required' }));
            }
            this.pushTokens.set(address, { token, platform: platform || 'unknown', registeredAt: Date.now() });
            console.log(`[DAI-Miner] Push token registered for ${address.slice(0, 12)}… (${platform})`);
            res.end(JSON.stringify({ ok: true }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // POST /api/push/send  { title, body, address? }
      // address omitted → broadcast to all registered wallets
      if (req.method === 'POST' && url.pathname === '/api/push/send') {
        // Localhost-only: a public caller could push arbitrary (phishing)
        // notifications to every registered wallet device.
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { title, body: msgBody, address, data } = JSON.parse(body);
            if (!title || !msgBody) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'title and body required' }));
            }

            // Pick target tokens
            const targets = address
              ? [this.pushTokens.get(address)?.token].filter(Boolean)
              : [...this.pushTokens.values()].map(r => r.token);

            if (!targets.length) {
              return res.end(JSON.stringify({ ok: true, sent: 0, reason: 'no registered tokens' }));
            }

            // Expo push API — sends up to 100 per request
            const messages = targets.map(t => ({
              to: t, title, body: msgBody,
              sound: 'default',
              data: data || {},
            }));

            let sent = 0;
            // Batch in chunks of 100 (Expo limit)
            for (let i = 0; i < messages.length; i += 100) {
              const chunk = messages.slice(i, i + 100);
              try {
                const r = await fetch('https://exp.host/--/api/v2/push/send', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                  body: JSON.stringify(chunk),
                  signal: AbortSignal.timeout(15000),
                });
                if (r.ok) sent += chunk.length;
              } catch { /* skip failed batch */ }
            }

            console.log(`[DAI-Miner] Push sent: "${title}" → ${sent}/${targets.length} tokens`);
            res.end(JSON.stringify({ ok: true, sent, total: targets.length }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/push/tokens') {
        const list = [...this.pushTokens.entries()].map(([addr, r]) => ({
          address: addr, platform: r.platform, registeredAt: r.registeredAt,
        }));
        return res.end(JSON.stringify({ tokens: list, count: list.length }));
      }

      // ── Transaction submission ────────────────────────────────────────────────
      if (req.method === 'POST' && url.pathname === '/api/tx/submit') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          try {
            const txData = JSON.parse(body);
            const tx = DAITransaction.fromJSON(txData);
            const result = this.txMempool.submit(tx);
            if (result === true) {
              // Gossip to peers so all miners can include it
              this.gossip.publish('new-tx', tx.toJSON()).catch(() => {});
              return res.end(JSON.stringify({ ok: true, txHash: tx.txHash, queueSize: this.txMempool.size() }));
            }
            // Idempotency: resubmitting the exact same signed tx (a retry after a
            // client timeout) is a success, not an error — the tx is already in
            // flight or mined. Clients should retry with the SAME tx rather than
            // rebuilding at a new nonce (which would double-send).
            if (result?.error === 'duplicate tx' || result?.error === 'tx already mined') {
              return res.end(JSON.stringify({ ok: true, txHash: tx.txHash, idempotent: true, note: result.error }));
            }
            res.statusCode = 400;
            res.end(JSON.stringify({ error: result.error || result }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/tx/pending') {
        const txs = this.txMempool.getPending(200).map(t => t.toJSON());
        return res.end(JSON.stringify({ txs, count: txs.length }));
      }

      // ── P2P gossip receive endpoint ───────────────────────────────────────────
      if (req.method === 'POST' && url.pathname === '/gossip') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const envelope = JSON.parse(body);
            await this.gossip.receive(envelope);
            // On a bootnode host, the miner is where all gossip funnels (nginx
            // routes /gossip here), but NAT-follower relay fanout lives on the
            // co-located bootnode. Forward the signed envelope so it can be
            // queued into followers' inboxes. Fire-and-forget; deduped per-inbox
            // by envelope id. Set relayForwardUrl only on bootnode hosts.
            if (this.config.relayForwardUrl && envelope?.signature) {
              fetch(`${this.config.relayForwardUrl.replace(/\/$/, '')}/gossip`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body,
                signal: AbortSignal.timeout(4000),
              }).catch(() => {});
            }
            res.end(JSON.stringify({ ok: true }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // ── QVAC cluster pairing (localhost only) ──
      // The desktop shows a code; a phone on the same Wi-Fi scans it and
      // announces an RPC worker. The next model load splits layers onto it.
      if (url.pathname === '/api/cluster') {
        const sendJson = (code, obj) => {
          res.statusCode = code;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify(obj));
        };
        if (!isTrulyLocalRequest(req)) return sendJson(403, { error: 'This endpoint is restricted to localhost.' });

        const persistCluster = (patch) => {
          const next = { ...(this.config.qvacCluster || {}), ...patch };
          this.config.qvacCluster = next;
          try {
            const cfgPath = this.config._configPath || path.join(os.homedir(), '.dai-miner', 'config.json');
            const saved = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
            saved.qvacCluster = { ...(saved.qvacCluster || {}), ...next };
            fs.writeFileSync(cfgPath, JSON.stringify(saved, null, 2));
            this.config.qvacCluster = saved.qvacCluster;
          } catch (e) {
            console.warn('[api/cluster] Could not persist config:', e.message);
          }
          return this.config.qvacCluster;
        };

        const snapshot = async (qvac, discover) => {
          const view = qvac?.clusterView ? qvac.clusterView() : {};
          const saved = this.config.qvacCluster || {};
          const out = {
            ok: true,
            topic: view.topic || saved.topic || null,
            allowRemote: view.allowRemote ?? !!saved.allowRemote,
            autoStart: view.autoStart ?? !!saved.autoStart,
            workerOnly: view.workerOnly ?? !!saved.workerOnly,
            workerRunning: !!view.workerRunning,
            serverId: view.serverId || null,
            url: view.url || null,
          };
          if (discover && qvac?.discoverClusterPeers && out.topic) {
            const peers = await qvac.discoverClusterPeers();
            out.peers = (peers || []).map((p) => ({
              url: p.url,
              devices: Array.isArray(p.devices) ? p.devices.length : 0,
            }));
          }
          return out;
        };

        if (req.method === 'GET') {
          (async () => {
            try {
              const qvac = await getQvacModels();
              sendJson(200, await snapshot(qvac, url.searchParams.get('discover') === '1'));
            } catch (e) {
              sendJson(502, { error: 'QVAC unavailable: ' + e.message });
            }
          })();
          return;
        }
        if (req.method !== 'POST') return sendJson(405, { error: 'GET or POST required' });

        let body = '';
        req.on('data', (c) => {
          body += c;
          if (body.length > 8192) req.destroy();
        });
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const action = String(payload.action || 'start');
            const qvac = await getQvacModels();
            if (!qvac) return sendJson(503, { error: 'QVAC unavailable' });

            if (action === 'stop') {
              persistCluster({ autoStart: false });
              if (qvac.configureCluster) qvac.configureCluster({ autoStart: false });
              if (qvac.stopClusterWorker) await qvac.stopClusterWorker();
              return sendJson(200, await snapshot(qvac, false));
            }

            if (action === 'reload') {
              const unloaded = qvac.unloadResident ? await qvac.unloadResident('llm') : [];
              const snap = await snapshot(qvac, true);
              snap.unloaded = unloaded;
              return sendJson(200, snap);
            }

            if (action !== 'start' && action !== 'rotate') {
              return sendJson(400, { error: 'action must be start, stop, rotate, or reload' });
            }

            let topic = typeof payload.topic === 'string' ? payload.topic.trim() : '';
            if (action === 'rotate' || !topic) topic = (this.config.qvacCluster || {}).topic || '';
            if (action === 'rotate' || !topic) topic = crypto.randomBytes(18).toString('base64url');
            const patch = {
              topic,
              allowRemote: true,
              autoStart: true,
              workerOnly: false,
            };
            persistCluster(patch);
            // The code is the topic the phone joins. Announcing from this
            // computer is optional: a missing RPC provider or a refused bind
            // must still leave the code on screen.
            let server = null;
            let startError = '';
            try {
              server = await qvac.startClusterWorker(patch);
            } catch (err) {
              startError = err.message || String(err);
              console.warn('[api/cluster] worker did not start:', startError);
            }
            const snap = await snapshot(qvac, false);
            snap.started = !!server;
            if (startError) snap.startError = startError;
            return sendJson(200, snap);
          } catch (e) {
            sendJson(400, { error: e.message });
          }
        });
        return;
      }

      // ── QVAC LLM endpoints (/api/chat, /api/generate, /api/models) ──
      // Ollama-compatible response shapes so existing clients keep working, but
      // inference runs in-process on QVAC. Restricted: localhost-only by default;
      // set config.llmApiKey to allow external access via "Authorization: Bearer".
      const llmPaths = ['/api/chat', '/api/generate', '/api/embeddings', '/api/models', '/api/models/download', '/api/models/status', '/api/qvac/tasks'];
      if (llmPaths.includes(url.pathname)) {
        const llmApiKey = this.config.llmApiKey;
        if (!isTrulyLocalRequest(req)) {
          if (!llmApiKey) {
            res.statusCode = 403;
            return res.end(JSON.stringify({ error: 'LLM API is restricted to localhost. Set llmApiKey in config to allow external access.' }));
          }
          const provided = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
          // Constant-time compare so a caller can't recover the key byte-by-byte via timing.
          const a = Buffer.from(provided);
          const b = Buffer.from(String(llmApiKey));
          if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            res.statusCode = 401;
            return res.end(JSON.stringify({ error: 'Invalid API key' }));
          }
        }

        const sendJson = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };

        // GET /api/qvac/tasks — slash commands and payload.task values this node runs.
        if (req.method === 'GET' && url.pathname === '/api/qvac/tasks') {
          return sendJson(200, { tasks: taskCatalog() });
        }

        // GET /api/models — built-in + loaded + registry models (Ollama /api/tags shape).
        if (url.pathname === '/api/models') {
          (async () => {
            try {
              const qvac = await getQvacModels();
              const list = qvac ? await qvac.listModels() : [];
              sendJson(200, { models: list.map(m => ({ name: m.name, model: m.name, label: m.label, type: m.type || 'llm', loaded: m.loaded, installed: m.installed })) });
            } catch (e) {
              sendJson(502, { error: 'QVAC unavailable: ' + e.message });
            }
          })();
          return;
        }

        // GET /api/models/status — download/warm-up progress for one model or all.
        // Lets headless operators and the UI watch (or discover a failed) model
        // download without scraping logs.
        if (req.method === 'GET' && url.pathname === '/api/models/status') {
          (async () => {
            try {
              const qvac = await getQvacModels();
              if (!qvac || typeof qvac.downloadStatus !== 'function') return sendJson(503, { error: 'QVAC unavailable' });
              const model = url.searchParams.get('model');
              const downloads = qvac.downloadStatus(model || undefined);
              sendJson(200, { downloads: model ? (downloads ? [downloads] : []) : downloads });
            } catch (e) {
              sendJson(502, { error: 'QVAC unavailable: ' + e.message });
            }
          })();
          return;
        }

        // POST endpoints — buffer body then run through QVAC.
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            // These three routes run the model. The only unpaid model call is
            // POST /chat/ask with private:true from localhost, so a direct hit
            // here is 402 before QVAC is touched. Listing models stays free.
            if (url.pathname === '/api/chat' || url.pathname === '/api/generate' || url.pathname === '/api/embeddings') {
              const refusal = unpaidModelCallRefusal({ local: isTrulyLocalRequest(req), isPrivate: false });
              return sendJson(refusal.status, { error: refusal.error, code: refusal.code });
            }
            const qvac = await getQvacModels();
            if (!qvac || !qvac.ENABLED) return sendJson(503, { error: 'Inference backend (QVAC) is unavailable on this device' });
            // Materialize attachments first (images need a path; text is inlined).
            // Accept payload.attachments or messages[].attachments (client-side).
            let chatMessages = Array.isArray(payload.messages) ? payload.messages : [];
            let hasImages = false;
            let attachFiles = [];
            const attachList = Array.isArray(payload.attachments) ? payload.attachments : [];
            // Also pull attachments embedded on the last user message (base64 form)
            const lastUser = [...chatMessages].reverse().find(m => m?.role === 'user');
            if (lastUser && Array.isArray(lastUser.clientAttachments)) {
              attachList.push(...lastUser.clientAttachments);
            }
            if (attachList.length) {
              const { files, errors } = materializeAttachments(attachList, { maxBytes: MAX_ATTACHMENT_BYTES });
              attachFiles = files;
              if (errors.length && !files.length) {
                return sendJson(400, { error: errors.join('; '), code: 'ATTACHMENT_ERROR' });
              }
              if (errors.length) console.warn('[api/chat] attachment warnings:', errors.join('; '));
              const applied = applyAttachmentsToMessages(chatMessages, files);
              chatMessages = applied.messages;
              hasImages = applied.hasImages;
            } else {
              // Already-materialized path attachments (from a prior hop)
              hasImages = chatMessages.some(m => Array.isArray(m.attachments) && m.attachments.some(a => a?.path));
            }

            const model = this._resolveRequestModel(payload.model, { hasImages });
            const chatUser = [...chatMessages].reverse().find(m => m?.role === 'user');
            const chatPrompt = typeof chatUser?.content === 'string' ? chatUser.content : '';
            const taskSpec = url.pathname === '/api/chat'
              ? resolveQvacTask({ task: payload.task, prompt: chatPrompt, payload, files: attachFiles })
              : { task: 'chat' };

            // POST /api/models/download {model?} — manual model download/retry.
            // This is the recovery path when the first-start download failed: no
            // load timeout, and a success resets the inference circuit breaker.
            if (url.pathname === '/api/models/download') {
              if (req.method !== 'POST') return sendJson(405, { error: 'POST required' });
              if (typeof qvac.downloadModel !== 'function') return sendJson(501, { error: 'Model download not supported by this build' });
              const current = qvac.downloadStatus ? qvac.downloadStatus(model) : null;
              if (current && current.state === 'downloading') {
                return sendJson(200, { ok: true, model, started: false, status: current });
              }
              qvac.downloadModel(model).catch(e => console.warn(`[api] Model download failed (${model}): ${e.message}`));
              return sendJson(202, {
                ok: true, model, started: true,
                status: qvac.downloadStatus ? qvac.downloadStatus(model) : null,
                hint: `Poll GET /api/models/status?model=${encodeURIComponent(model)} for progress`,
              });
            }

            if (url.pathname === '/api/embeddings') {
              const raw = payload.input ?? payload.prompt ?? payload.text ?? '';
              const inputs = (Array.isArray(raw) ? raw : [raw]).map(item => String(item ?? ''));
              if (!inputs.some(item => item.trim())) return sendJson(400, { error: 'input text is required' });
              const embedModel = payload.model || 'embeddinggemma-300m';
              const embeddings = [];
              for (const item of inputs) {
                const vec = await qvac.embed(item, { model: embedModel });
                if (!vec) return sendJson(503, { error: 'Embeddings are unavailable (QVAC could not run the embedding model)' });
                embeddings.push(vec);
              }
              return sendJson(200, { model: embedModel, embeddings });
            }

            // Distinguish "not downloaded" from "backend can't run it" up front, so
            // the user gets an actionable message instead of "produced no output".
            // A non-chat task loads its own model, so a missing chat model must not block it.
            const skipInstallCheck = url.pathname === '/api/embeddings'
              || (url.pathname === '/api/chat' && taskSpec.task !== 'chat');
            if (!skipInstallCheck && qvac.isInstalled && !(await qvac.isInstalled(model))) {
              return sendJson(503, { error: `Model "${model}" is not installed on this device. Download it first, or pick an installed model.`, code: 'MODEL_NOT_INSTALLED' });
            }

            if (url.pathname === '/api/chat') {
              const messages = chatMessages;
              const taskHit = await this._runExplicitQvacTask({
                prompt: chatPrompt,
                files: attachFiles,
                payload,
                model,
              });
              if (taskHit?.inject && chatUser && typeof chatUser.content === 'string') {
                chatUser.content = taskHit.inject + chatUser.content;
              }
              if (taskHit?.reply) {
                const shown = presentChatReply(chatPrompt, taskHit.reply);
                const usedModel = taskHit.model || model;
                if (payload.stream) {
                  res.statusCode = 200;
                  res.setHeader('Content-Type', 'application/x-ndjson');
                  res.write(JSON.stringify({ model: usedModel, message: { role: 'assistant', content: shown }, done: false }) + '\n');
                  res.write(JSON.stringify({ model: usedModel, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, task: taskHit.task }) + '\n');
                  return res.end();
                }
                return sendJson(200, { model: usedModel, created_at: new Date().toISOString(), message: { role: 'assistant', content: shown }, done: true, task: taskHit.task });
              }

              // Route through the tool/skill matcher before falling back to a
              // bare model call.
              //
              // /api/chat is the Ollama-shaped passthrough the desktop chat
              // uses, and it went straight to the LLM with no tools. So "what
              // is the weather in astana?" -- which the catalog scores as a
              // clear public-apis/weather hit -- reached a local model with no
              // way to answer it, and the model correctly said it had no
              // real-time data. The routing was working; nothing was asking it.
              //
              // Same helper /chat/ask and the compute board use, so there is
              // one implementation. It is best-effort and never throws: no
              // match, or a tool that fails, falls through to the model exactly
              // as before.
              const lastUser = [...(messages || [])].reverse().find(m => m?.role === 'user');
              let routed = null;
              // Same rule as /chat/ask: an image or a clip is not a tool call.
              const skipMediaRoute = hasImages || attachmentBypassesRouter(attachFiles);
              if (lastUser?.content && !skipMediaRoute) {
                try { routed = await this._routeComputePrompt(String(lastUser.content), model); }
                catch { routed = null; }
              }
              // Stream newline-delimited JSON when the client asks for it (Ollama shape +
              // what the Electron chat UI parses). Each token is one line; a final
              // {done:true} line closes it. Non-stream callers still get one JSON object.
              if (payload.stream) {
                res.statusCode = 200;
                res.setHeader('Content-Type', 'application/x-ndjson');
                const line = (obj) => { try { res.write(JSON.stringify(obj) + '\n'); } catch { /* client gone */ } };

                // A tool answered — emit it in the same NDJSON shape the client
                // already parses, so streaming behaviour is unchanged.
                if (routed?.reply) {
                  line({ model, message: { role: 'assistant', content: routed.reply }, done: false });
                  line({ model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, skillId: routed.skillId || null });
                  return res.end();
                }
                // Count what actually reached the client, so a run that streamed
                // and then died is not reported as "produced no output" -- that
                // sent people looking at QVAC when the model had in fact
                // generated for 90 seconds and been cut off.
                let streamed = 0;
                const gen = qvacGenerationOpts(payload);
                const rawReply = await qvac.chat(messages, {
                  model, timeLimit: hasImages ? 180_000 : 90_000, ...gen,
                  onToken: (t) => { streamed++; line({ model, message: { role: 'assistant', content: t }, done: false }); },
                });
                const reply = qvacReplyText(rawReply);
                if (reply == null) {
                  line({ error: streamed > 0
                    ? `Model "${model}" started generating (${streamed} tokens) but did not finish — it was cut off by the time limit or the runtime stopped. Try a shorter prompt or a smaller model.`
                    : `Model "${model}" produced no output (QVAC unavailable)` });
                  return res.end();
                }
                const detail = rawReply && typeof rawReply === 'object' ? rawReply : null;
                line({
                  model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true,
                  ...(detail?.logprobs ? { logprobs: detail.logprobs } : {}),
                  ...(detail?.assistantReasoning ? { reasoning: detail.assistantReasoning } : {}),
                });
                return res.end();
              }
              // Non-stream callers get the routed answer too, or the two
              // shapes of this endpoint would disagree about what it can do.
              if (routed?.reply) {
                return sendJson(200, { model, created_at: new Date().toISOString(), message: { role: 'assistant', content: routed.reply }, done: true, skillId: routed.skillId || null });
              }
              const gen = qvacGenerationOpts(payload);
              const rawReply = await qvac.chat(messages, { model, timeLimit: hasImages ? 180_000 : 90_000, ...gen });
              const reply = qvacReplyText(rawReply);
              if (reply == null) return sendJson(503, { error: `Model "${model}" produced no output (QVAC unavailable)` });
              const shown = presentChatReply(typeof lastUser?.content === 'string' ? lastUser.content : '', reply);
              const detail = rawReply && typeof rawReply === 'object' ? rawReply : null;
              return sendJson(200, {
                model, created_at: new Date().toISOString(), message: { role: 'assistant', content: shown }, done: true,
                ...(detail?.logprobs ? { logprobs: detail.logprobs } : {}),
                ...(detail?.assistantReasoning ? { reasoning: detail.assistantReasoning } : {}),
              });
            }

            // /api/generate
            const gen = qvacGenerationOpts(payload);
            const rawReply = await qvac.complete(String(payload.prompt || ''), { model, timeLimit: 90_000, systemPrompt: payload.system, ...gen });
            const reply = qvacReplyText(rawReply);
            if (reply == null) return sendJson(503, { error: `Model "${model}" produced no output (QVAC unavailable)` });
            const detail = rawReply && typeof rawReply === 'object' ? rawReply : null;
            return sendJson(200, {
              model, created_at: new Date().toISOString(), response: reply, done: true,
              ...(detail?.logprobs ? { logprobs: detail.logprobs } : {}),
              ...(detail?.assistantReasoning ? { reasoning: detail.assistantReasoning } : {}),
            });
          } catch (e) {
            return sendJson(400, { error: e.message });
          }
        });
        return;
      }

      // ── OpenAI-compatible API (/v1/models, /v1/chat/completions) ─────────────
      // Public compute surface. Every completion needs a signed bid (dai.paymentTx).
      // Desktop private chat is POST /chat/ask with private:true, not this route.
      // The response carries an OpenAI-shaped `usage` block metered from the real run,
      // plus X-DAI-Fee / X-DAI-Model headers.
      if (url.pathname === '/v1/models') {
        const sendJson = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
        (async () => {
          try {
            const qvac = await getQvacModels();
            const list = qvac ? await qvac.listModels() : [];
            sendJson(200, { object: 'list', data: list.map(m => ({ id: m.name, object: 'model', created: 0, owned_by: 'dai', label: m.label, loaded: m.loaded })) });
          } catch (e) {
            sendJson(502, { error: { message: 'QVAC unavailable: ' + e.message, type: 'server_error' } });
          }
        })();
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
        const sendJson = (code, obj) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(obj)); };
        const oaiError = (code, message, type = 'invalid_request_error', extra = {}) => sendJson(code, { error: { message, type, ...extra } });
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const messages = Array.isArray(payload.messages) ? payload.messages : [];
            if (!messages.length) return oaiError(400, 'messages[] is required');
            if (payload.stream) return oaiError(400, 'stream:true is not yet supported on this endpoint — request a non-streaming completion', 'not_supported');

            const qvac = await getQvacModels();
            if (!qvac || !qvac.ENABLED) return oaiError(503, 'Inference backend (QVAC) is unavailable', 'server_error');
            const model = payload.model || this.config.model || 'qwen3-1.7b';

            // Payment envelope: body.dai { jobId, requesterAddress, maxBudget, paymentTx }
            // (headers accepted as an alternative for OpenAI SDKs that can't extend the body).
            const dai = payload.dai || {};
            const jobId            = dai.jobId            || req.headers['x-dai-job-id'] || null;
            const requesterAddress = dai.requesterAddress || req.headers['x-dai-requester'] || null;
            const maxBudget        = Number(dai.maxBudget != null ? dai.maxBudget : req.headers['x-dai-max-budget']) || 0;
            let   paymentTx        = dai.paymentTx || null;
            if (!paymentTx && req.headers['x-dai-payment']) {
              try { paymentTx = JSON.parse(req.headers['x-dai-payment']); } catch { /* malformed header — treated as missing proof */ }
            }

            const buildResponse = (text, usage) => ({
              id: 'chatcmpl-' + crypto.randomBytes(12).toString('hex'),
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model,
              choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
              usage: { prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens, total_tokens: usage.totalTokens },
            });

            const r = await this._runPaidCompute({ jobId, requesterAddress, maxBudget, paymentTx, messages, model });
            if (r.error) return oaiError(r.status || 402, r.error, 'payment_required', { code: r.code, minFee: r.minFee, minTokens: r.minTokens });
            res.setHeader('X-DAI-Model', r.model);
            res.setHeader('X-DAI-Fee', String(r.fee));
            return sendJson(200, buildResponse(r.text, r.usage));
          } catch (e) {
            return oaiError(400, e.message);
          }
        });
        return;
      }

      // ── Network-wide model discovery (local Ollama models + models peers report) ──
      if (req.method === 'GET' && url.pathname === '/api/network-models') {
        (async () => {
          try {
            const models = await this._getNetworkModels();
            res.end(JSON.stringify({ models }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        })();
        return;
      }

      // ── Brain state API (/api/brain/*) ────────────────────────────────────────
      if (url.pathname === '/api/brain/state') {
        const brainDir = getBrainDataDir();
        try {
          const weights = brainDir && fs.existsSync(path.join(brainDir, 'weights.json'))
            ? JSON.parse(fs.readFileSync(path.join(brainDir, 'weights.json'), 'utf8'))
            : {};
          const feedbackCount = brainDir && fs.existsSync(path.join(brainDir, 'feedback.json'))
            ? JSON.parse(fs.readFileSync(path.join(brainDir, 'feedback.json'), 'utf8')).length
            : 0;
          const fullState = brainDir && fs.existsSync(path.join(brainDir, 'brain_state.md'))
            ? fs.readFileSync(path.join(brainDir, 'brain_state.md'), 'utf8')
            : '';
          // ?full=1 returns complete state; default returns first 2000 chars for sidebar display
          const wantFull = url.searchParams?.get('full') === '1';
          const stateSummary = wantFull ? fullState : fullState.slice(0, 2000);
          return res.end(JSON.stringify({
            dataDir: brainDir,
            weightsCount: Object.keys(weights).length,
            feedbackCount,
            stateSummary,
            model: this.config.model || 'qwen3-1.7b',
            backend: 'qvac',
          }));
        } catch (e) {
          res.statusCode = 500;
          return res.end(JSON.stringify({ error: e.message }));
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/brain/weights') {
        const brainDir = getBrainDataDir();
        const weightsPath = brainDir && path.join(brainDir, 'weights.json');
        if (weightsPath && fs.existsSync(weightsPath)) {
          return res.end(fs.readFileSync(weightsPath));
        }
        return res.end(JSON.stringify({}));
      }

      if (req.method === 'POST' && url.pathname === '/api/brain/feedback') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { address, aiVerdict, correction, comment, signals } = JSON.parse(body);
            if (!address || !aiVerdict || !correction) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'address, aiVerdict, correction required' }));
            }
            const b = await getBrain();
            if (!b?.onVerdictFeedback) {
              res.statusCode = 503;
              return res.end(JSON.stringify({ error: 'Brain not loaded' }));
            }
            await b.onVerdictFeedback(address, aiVerdict, correction, comment || '', signals || []);

            // Buffer for inclusion in the next mined block
            this.pendingBrainTransitions.push({ type: 'brain-feedback', address, aiVerdict, correction, comment, signals });

            // Pin updated brain state to IPFS (fire-and-forget)
            this.ipfsSync.onBrainUpdated().catch(() => {});

            // Broadcast to network
            if (!this.brainSync) this._initBrainSync();
            if (this.brainSync) {
              this.brainSync.publishFeedback(
                { address, aiVerdict, correction, comment, signals },
                this.peers,
                this.config.bootnodes
              ).catch(() => {});
            }

            return res.end(JSON.stringify({ ok: true, broadcast: !!this.brainSync }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/brain/vote') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { method, voteType, vote, stakeWeight, feedback } = JSON.parse(body);
            if (!method || !voteType || !vote) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'method, voteType, vote required' }));
            }
            const b = await getBrain();
            if (!b?.onVote) {
              res.statusCode = 503;
              return res.end(JSON.stringify({ error: 'Brain not loaded' }));
            }
            await b.onVote(method, voteType, vote, stakeWeight || 1, feedback || null);

            // Buffer for inclusion in the next mined block
            this.pendingBrainTransitions.push({ type: 'brain-weight', method, voteType, vote, stakeWeight, feedback });

            // Pin updated brain state to IPFS (fire-and-forget)
            this.ipfsSync.onBrainUpdated().catch(() => {});

            // Broadcast to network
            if (!this.brainSync) this._initBrainSync();
            if (this.brainSync) {
              this.brainSync.publishWeightUpdate(
                { method, voteType, vote, stakeWeight, feedback },
                this.peers,
                this.config.bootnodes
              ).catch(() => {});
            }

            return res.end(JSON.stringify({ ok: true, broadcast: !!this.brainSync }));
          } catch (e) {
            res.statusCode = 500;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // Receive brain events pushed by other miners (real-time peer broadcast)
      if (req.method === 'POST' && url.pathname === '/api/brain/sync/event') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const event = JSON.parse(body);
            if (!this.brainSync) this._initBrainSync();
            if (!this.brainSync) return res.end(JSON.stringify({ ok: false, reason: 'brain sync not ready' }));

            const brain = await getBrain().catch(() => null);
            const applied = await this.brainSync.applyEvent(event, brain);
            return res.end(JSON.stringify({ ok: true, applied }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // ── Skills API (/api/skills/*) ────────────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/api/skills') {
        const walletParam = url.searchParams?.get('wallet') || null;
        // The list omits `context` and `code`: they are only read by the detail
        // view, and at 88 skills they are 659 KB of the 709 KB response. The
        // detail view fetches one skill from GET /api/skills/:id instead.
        const skills = skillsManager.getAllSkills().map(s => {
          const stakeInfo = this._skillStakes.get(s.id) || { total: 0, stakers: new Map() };
          const myStake = walletParam ? (stakeInfo.stakers?.get(walletParam) || 0) : 0;
          const { context, code, ...rest } = s;
          return {
            ...rest,
            contextLength: context ? String(context).length : 0,
            hasCode: !!code,
            totalStaked: stakeInfo.total || 0,
            myStake,
            enabled: this.isSkillEnabled(s.id),
          };
        });
        return res.end(JSON.stringify({
          skills,
          stakeVault: this.SKILL_STAKE_VAULT,
          economics: {
            proposeFeeDai: SKILL_PROPOSE_FEE_DAI,
          },
        }));
      }

      // ── Skill prefs: GET /api/skills/prefs ───────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/api/skills/prefs') {
        return res.end(JSON.stringify({ enabled: [...this._skillPrefs] }));
      }

      // ── One skill in full: GET /api/skills/:skillId ──────────────────────────
      // Matched after /prefs and restricted to a single path segment so it can
      // shadow neither that nor the /:id/stakes and /:id/stake routes below.
      {
        const m = req.method === 'GET' && url.pathname.match(/^\/api\/skills\/([^/]+)$/);
        if (m && m[1] !== 'prefs') {
          const id = decodeURIComponent(m[1]);
          const skill = skillsManager.getAllSkills().find(s => s.id === id);
          if (!skill) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'unknown skill' })); }
          const stakeInfo = this._skillStakes.get(id) || { total: 0, stakers: new Map() };
          const walletQ = url.searchParams?.get('wallet') || null;
          return res.end(JSON.stringify({
            skill: {
              ...skill,
              totalStaked: stakeInfo.total || 0,
              myStake: walletQ ? (stakeInfo.stakers?.get(walletQ) || 0) : 0,
              enabled: this.isSkillEnabled(id),
            },
          }));
        }
      }

      // ── Skill enable/disable: POST /api/skills/:skillId/enable|disable ───────
      const skillToggleMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/(enable|disable)$/);
      if (req.method === 'POST' && skillToggleMatch) {
        const skillId = decodeURIComponent(skillToggleMatch[1]);
        const action  = skillToggleMatch[2];
        if (action === 'enable') {
          this._skillPrefs.add(skillId);
          this._explicitDisabled.delete(skillId); // un-mark any explicit disable
        } else {
          this._skillPrefs.delete(skillId);
          if (DEFAULT_ENABLED_SKILLS.has(skillId)) {
            this._explicitDisabled.add(skillId);  // remember this default was turned off
          }
        }
        this._saveSkillPrefs();
        return res.end(JSON.stringify({ ok: true, skillId, enabled: this.isSkillEnabled(skillId) }));
      }

      // ── Chat skill routing: POST /chat/route ─────────────────────────────────
      if (req.method === 'POST' && url.pathname === '/chat/route') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const { message, budget = 0 } = JSON.parse(body);
            if (!message) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'message required' })); }
            // Classification only. The planner model is not called.
            const route = await this._routeMessage(message, {
              llm: async () => { throw new Error('chat-route does not call the model'); },
              plannerTimeoutMs: 1,
            });
            return res.end(JSON.stringify({ ...route, budget }));
          } catch (err) {
            res.end(JSON.stringify({ type: 'chat', error: err.message }));
          }
        });
        return;
      }

      // ── POST /chat/ask ────────────────────────────────────────────────────────
      // Unpaid only for private:true on a localhost socket. That path calls the
      // local model. It does not relay to a peer and it does not call an
      // external provider. Every other caller gets 402 before the model runs.
      if (req.method === 'POST' && url.pathname === '/chat/ask') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          let message = '';
          let isPrivate = false;
          const say = (text) => presentChatReply(message, text);
          try {
            const parsedAsk = JSON.parse(body);
            isPrivate = parsedAsk.private === true;
            const refusal = unpaidModelCallRefusal({
              local: isTrulyLocalRequest(req),
              isPrivate,
            });
            if (refusal) {
              res.statusCode = refusal.status;
              return res.end(JSON.stringify({ error: refusal.error, code: refusal.code }));
            }
            const {
              message: rawMessage, history = [], model: reqModel,
              datasetId: forcedDatasetId, skillMemory = null, requesterAddress: reqRequester = null,
              skipHistoryMatch = false, attachments: rawAttachments = null,
            } = parsedAsk;
            // Materialize chat attachments early (text inline + image paths for vision models).
            message = (rawMessage || '').trim();
            let askAttachments = null;
            let askHasImages = false;
            let askFiles = [];
            if (Array.isArray(rawAttachments) && rawAttachments.length) {
              const { files, errors } = materializeAttachments(rawAttachments, { maxBytes: MAX_ATTACHMENT_BYTES });
              askFiles = files;
              if (errors.length && !files.length) {
                res.statusCode = 400;
                return res.end(JSON.stringify({ error: errors.join('; '), code: 'ATTACHMENT_ERROR' }));
              }
              if (errors.length) console.warn('[chat/ask] attachment warnings:', errors.join('; '));
              const applied = applyAttachmentsToMessages(
                [{ role: 'user', content: message || 'Please analyze the attached file(s).' }],
                files,
              );
              askAttachments = applied.messages;
              askHasImages = applied.hasImages;
              message = applied.messages.find(m => m.role === 'user')?.content || message;
            }
            const askAudio = askFiles.some(f => f && f.kind === 'audio');
            if (askAudio || parsedAsk.task) {
              const askedTranscribe = String(parsedAsk.task || '').replace(/^\//, '').toLowerCase() === 'transcribe'
                || /^\/transcribe\b/i.test(message);
              try {
                const taskHit = await this._runExplicitQvacTask({
                  prompt: message,
                  files: askFiles,
                  payload: parsedAsk,
                  model: reqModel || null,
                });
                if (taskHit?.reply && taskHit.task === 'transcribe') {
                  return res.end(JSON.stringify({
                    type: 'chat',
                    message: String(taskHit.reply).trim(),
                    task: 'transcribe',
                  }));
                }
                if (taskHit?.reply) {
                  return res.end(JSON.stringify({
                    type: 'chat',
                    message: say(taskHit.reply),
                    task: taskHit.task,
                  }));
                }
                if (taskHit?.inject) {
                  message = taskHit.inject + message;
                  if (Array.isArray(askAttachments)) {
                    askAttachments = askAttachments.map((m) => (
                      m?.role === 'user' && typeof m.content === 'string'
                        ? { ...m, content: taskHit.inject + m.content }
                        : m
                    ));
                  }
                }
              } catch (err) {
                if (askedTranscribe) {
                  res.statusCode = 503;
                  return res.end(JSON.stringify({
                    error: err.message || 'Transcription failed',
                    code: 'TRANSCRIBE_FAILED',
                  }));
                }
              }
            }
            if (!message && !askAttachments) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'message required' }));
            }
            if (!message) message = 'Please analyze the attached file(s).';

            const requesterAddress = reqRequester || (!isPrivate ? (this.config.daiWallet || this.config.wallet) : null);

            // An image or a clip is the question. The text router, a chain-history
            // hit, and a follow-up skill memory all answer without looking at it.
            const attachmentDirect = askHasImages || askAudio;
            if (!attachmentDirect && !skipHistoryMatch && this.chatHistorySearch?.enabled) {
              try {
                await this.chatHistorySearch.init();
                const repeat = await this.chatHistorySearch.matchRepetitive({ q: message, wallet: requesterAddress, minScore: 0.86 });
                if (repeat?.reply) {
                  return res.end(JSON.stringify({
                    type: 'chat',
                    message: say(repeat.reply),
                    fromChainHistory: true,
                    jobId: repeat.jobId,
                    matchScore: repeat.score,
                    skillId: repeat.skillId,
                  }));
                }
              } catch { /* non-fatal — continue to normal chat */ }
            }
            let chainContext = null;
            if (!isPrivate && requesterAddress) {
              const localRecords = this.jobResults ? Array.from(this.jobResults.values()) : [];
              chainContext = buildWalletJobContext(this.chain, requesterAddress, { limit: 20, localRecords, chatTurnLimit: 8, decryptKey: this._encKeyFor(requesterAddress) });
            }
            const historyWithChain = _mergeHistoryWithChainTurns(history, chainContext?.chatTurns);

            // Follow-up questions ("give me the link") — answer from prior skill data in history
            if (!attachmentDirect && _isFollowUpQuestion(message)) {
              const mem = skillMemory
                || chainContext?.latestSkillMemory
                || [...history].reverse().find(h => h._skillMemory)?._skillMemory;
              if (mem) {
                const reply = _answerFromSkillMemory(message, mem);
                if (reply) return res.end(JSON.stringify({ type: 'chat', message: say(reply), skill: mem.skillId, fromMemory: true, fromChain: !!mem.fromChain }));
              }
            }

            // Private mode: never leaves this device — no peer relay, no network-only
            // model routing, no cloud AI provider fallback. Just the local Ollama instance.
            if (isPrivate && reqModel) {
              try {
                const networkModels = await this._getNetworkModels();
                const known = networkModels.find(m => m.name === reqModel);
                if (known && !known.local) {
                  res.statusCode = 400;
                  return res.end(JSON.stringify({ error: `Model "${reqModel}" is only available on the network — switch to Public mode or pick a local model.` }));
                }
              } catch { /* ignore — fall through to local attempt */ }
            }

            const route = attachmentDirect ? { type: 'chat' } : await this._routeMessage(message);

            if (route.type === 'skill') {
              const skillEntry = skillsManager.getSkill(route.skillId);
              // Builtin (private) skills run inline — no job queue, no fee required
              if (skillEntry?.private === true && skillEntry?.code) {
                try {
                  const { output } = await skillsManager.runSkill(route.skillId, route.input, this.config);
                  const selModel   = reqModel || this.config.model;
                  const systemContent = _skillLlmSystemPrompt(route.skillId, skillEntry.context);
                  const dataLimit = SOCIAL_SKILL_IDS.has(route.skillId) ? 12000 : 6000;
                  const dataStr = JSON.stringify(output, null, 2).slice(0, dataLimit);
                  const histSnippet = historyWithChain.slice(-6).map(h => `${h.role}: ${(h.content || '').slice(0, 300)}`).join('\n');
                  const userContent = [
                    histSnippet ? `Recent conversation:\n${histSnippet}\n` : '',
                    `Fetched data:\n${dataStr}`,
                    `\nUser question: ${message}`,
                  ].filter(Boolean).join('\n');
                  const llmReply = await this._llmChat(
                    [{ role: 'system', content: systemContent }, { role: 'user', content: userContent }],
                    { model: selModel, timeoutMs: 40_000 },
                  );
                  const reply = say(llmReply.trim() || _formatSkillOutputFallback(route.skillId, output));
                  return res.end(JSON.stringify({
                    type: 'chat', message: reply, skill: route.skillId,
                    skillMemory: { skillId: route.skillId, output, at: Date.now() },
                  }));
                } catch (e) {
                  console.warn('[chat/ask] inline skill error:', e.message);
                  // fall through to job routing
                }
              }

              // Knowledge-only skills (no sandboxed code — just reference docs in `context`,
              // e.g. ported third-party skill packs) answer directly from that text.
              // No fetch, no job queue, no fee — it's pure local reference material.
              if (skillEntry?.private === true && !skillEntry?.code && skillEntry?.context) {
                try {
                  const selModel   = reqModel || this.config.model;
                  const systemContent = [
                    'You are a helpful assistant with access to specialized reference documentation.',
                    'Answer the user\'s question using the reference material below. Be specific and practical.',
                    'Write in clear, human-readable Markdown. Do not mention tools or MCP servers you don\'t actually have access to —',
                    'if the material references one, explain the underlying concept instead.',
                    `\nReference documentation (${route.skillId}):\n${skillEntry.context.slice(0, SKILL_CONTEXT_MAX)}`,
                  ].join('\n');
                  const llmReply = (await this._llmChat(
                    [{ role: 'system', content: systemContent }, { role: 'user', content: message }],
                    { model: selModel, timeoutMs: 40_000 },
                  )).trim();
                  if (llmReply) return res.end(JSON.stringify({ type: 'chat', message: say(llmReply), skill: route.skillId }));
                } catch (e) {
                  console.warn('[chat/ask] inline knowledge-skill error:', e.message);
                  // fall through to job routing (will fail there too, but keeps a consistent error shape)
                }
              }

              return res.end(JSON.stringify({ type: 'skill', skillId: route.skillId, input: route.input, skillContext: route.skillContext }));
            }

            // ── Sequenced generation + skill (e.g. "create an ERC20 contract and audit it") ──
            // _routeMessage only emits 'sequence' when the matched skill is knowledge-only
            // (reference text, no sandboxed code) — see the hasCode check there. Generate
            // first, then feed the generated content into the skill's reference material as
            // context for a second LLM call. Falls through to plain chat if generation fails.
            if (route.type === 'sequence') {
              const seq = await this._answerSequence(route, { model: reqModel, message });
              if (seq) return res.end(JSON.stringify({ type: 'chat', message: say(seq.reply), sequence: { skillId: seq.skillId } }));
              // falls through to plain chat below (generation or skill step produced nothing)
            }

            // ── Hugging Face model suggestion (video/image/audio generation) ───────
            if (route.type === 'hf-model') {
              const hf = await this._answerHfModel(route, { model: reqModel });
              if (hf) return res.end(JSON.stringify({ type: 'chat', message: say(hf.reply), hfModels: hf.hfModels }));
              // falls through to plain chat below
            }

            // ── Hugging Face dataset pipeline ─────────────────────────────────────
            // No skill matched, but the message explicitly referenced a dataset.
            // Search HF → let the local LLM pick a match → answer from a local/peer
            // copy, or (if nobody has it) ask the user to approve a download.
            // Falls through to plain chat below if no relevant dataset is found.
            if (route.type === 'dataset') {
              const ds = await this._answerDataset(route, { model: reqModel, message, history, forcedDatasetId });
              if (ds?.needsDownload) {
                res.statusCode = 412;
                return res.end(JSON.stringify({
                  error: `Answering this may require the "${ds.needsDownload.datasetId}" dataset, which isn't installed locally or on a known peer.`,
                  code: 'HF_DATASET_DOWNLOAD_REQUIRED',
                  datasetId: ds.needsDownload.datasetId,
                  description: ds.needsDownload.description,
                  estimatedSizeBytes: ds.needsDownload.estimatedSizeBytes,
                  installInstructions: [
                    'Approve the download prompt in Chat, or',
                    `POST /api/hf-dataset/${ds.needsDownload.datasetId}/download on your miner API`,
                    'Studio → Files lists installed copies',
                    'Stored under ~/.dai-miner/brain-data/hf-datasets/',
                  ].join(' '),
                }));
              }
              if (ds) return res.end(JSON.stringify({ type: 'chat', message: say(ds.reply), dataset: ds.datasetId, ...(ds._fromPeer ? { _fromPeer: true } : {}) }));
              // no relevant dataset found, or it produced nothing — fall through to plain chat
            }

            // ── Unified task cascade (skills + MCP + datasets + HF models) ─────
            // Handles mixed multi-step requests like "weather yesterday and generate
            // an image with the degree on it" or multi-shop MCP BI queries.
            if (route.type === 'tasks' && route.tasks) {
              try {
                const selModel = reqModel || this.config.model;
                const { reply, results } = await this._runTaskCascade(route.tasks, { model: selModel, message });
                // Dataset download gate: if a dataset task needs install approval
                const needDs = (results || []).find(r => r.kind === 'dataset' && r.ok && r.output && r.output.installed === false && r.output.datasetId);
                if (needDs && !forcedDatasetId) {
                  res.statusCode = 412;
                  return res.end(JSON.stringify({
                    error: `Answering this may require the "${needDs.output.datasetId}" dataset, which isn't installed locally.`,
                    code: 'HF_DATASET_DOWNLOAD_REQUIRED',
                    datasetId: needDs.output.datasetId,
                    description: '',
                    estimatedSizeBytes: null,
                    installInstructions: [
                      'Approve the download prompt in Chat, or',
                      `POST /api/hf-dataset/${needDs.output.datasetId}/download on your miner API`,
                      'Studio → Files lists installed copies',
                    ].join(' '),
                  }));
                }
                return res.end(JSON.stringify({
                  type: 'chat',
                  message: say(reply || 'Task cascade produced no output.'),
                  cascade: true,
                  tasks: true,
                  jobs: (results || []).map(r => ({
                    id: r.id, kind: r.kind, skillId: r.skillId, server: r.server,
                    ok: r.ok, error: r.error, ms: r.ms,
                  })),
                }));
              } catch (e) {
                console.warn('[chat/ask] task cascade error:', e.message);
                // fall through
              }
            }

            if (route.type === 'cascade') {
              // Prefer the full task plan when present (skills-only legacy path still works).
              if (route.tasks) {
                try {
                  const selModel = reqModel || this.config.model;
                  const { reply, results } = await this._runTaskCascade(route.tasks, { model: selModel, message });
                  return res.end(JSON.stringify({
                    type: 'chat', message: say(reply || 'Cascade produced no output.'),
                    cascade: true, tasks: true,
                    jobs: (results || []).map(r => ({ id: r.id, kind: r.kind, skillId: r.skillId, ok: r.ok })),
                  }));
                } catch (e) {
                  console.warn('[chat/ask] cascade-via-tasks error:', e.message);
                }
              }
              // Run all cascade skills in parallel, then synthesize with LLM.
              // Knowledge-only skills (no code) have nothing to "run" — feed their
              // reference text directly into the synthesis step instead.
              const jobResults = await Promise.allSettled(
                route.jobs.map(async job => {
                  const entry = skillsManager.getSkill(job.skillId);
                  if (!entry?.code && entry?.context) {
                    return { skillId: job.skillId, output: { reference: entry.context.slice(0, SKILL_JOB_CONTEXT_MAX) } };
                  }
                  const { output } = await skillsManager.runSkill(job.skillId, job.input, this.config);
                  return { skillId: job.skillId, output };
                })
              );
              const results = jobResults.map((r, i) => ({
                skillId: route.jobs[i].skillId,
                output: r.status === 'fulfilled' ? r.value.output : { error: r.reason?.message || 'skill failed' },
              }));

              const selModel   = reqModel || this.config.model;
              const resultsBlock = results.map(r =>
                `[${r.skillId}]:\n${JSON.stringify(r.output, null, 2).slice(0, 1500)}`
              ).join('\n\n---\n\n');
              const synthPrompt = `The user asked: "${message.slice(0, 400)}"\n\nYou ran ${results.length} parallel skill lookups. Results:\n\n${resultsBlock}\n\nSynthesize all results into a clear, complete answer. Be concise and direct.`;
              try {
                const synthReply = await this._llmChat(
                  [{ role: 'user', content: synthPrompt }],
                  { model: selModel, timeoutMs: 40_000 },
                );
                const reply = say(synthReply || results.map(r => presentChatReply(message, typeof r.output === 'string' ? r.output : JSON.stringify(r.output))).join('\n\n'));
                return res.end(JSON.stringify({ type: 'chat', message: reply, cascade: true, jobs: results }));
              } catch {
                const reply = say(results.map(r => presentChatReply(message, typeof r.output === 'string' ? r.output : JSON.stringify(r.output))).join('\n\n'));
                return res.end(JSON.stringify({ type: 'chat', message: reply, cascade: true, jobs: results }));
              }
            }

            // Private mode stays on this machine. A network-only model was already
            // rejected above. Do not relay the prompt to a peer.

            // Local LLM answer (non-streaming so any client can use it).
            // Routes through the MCP tool loop when MCP servers are connected;
            // otherwise _mcpChat falls straight through to a plain completion.
            // Image and audio turns skip that loop: a vision model is asked to
            // look, and a transcript is already in the text. The first vision
            // download is larger than the 40s text timeout.
            const selModel = this._resolveRequestModel(reqModel || this.config.model, { hasImages: askHasImages });
            const prior = attachmentDirect ? stripUnseenFileNotesFromMessages(history) : history;
            const messages = askAttachments
              ? [...prior, ...askAttachments]
              : [...prior, { role: 'user', content: message }];
            const timeoutMs = askHasImages ? 180_000 : (askAudio ? 90_000 : 40_000);
            const reply = attachmentDirect
              ? await this._llmChat(messages, { model: selModel, timeoutMs })
              : await this._mcpChat(messages, { model: selModel, timeoutMs });

            // 2nd-pass web search: if LLM says it can't access internet, run web_search and retry
            const LLM_NO_WEB_RE = /(?:don['']t|do not|cannot|can['']t|no|lack|without).{0,40}(?:internet|web|real.?time|online|access|current|browse|search)/i;
            const NEEDS_SEARCH_RE = /(?:latest|current|recent|up-to-date).{0,30}(?:information|news|data|event)/i;
            const webSearchEntry = skillsManager.getSkill('web_search');
            if (!attachmentDirect && (LLM_NO_WEB_RE.test(reply) || NEEDS_SEARCH_RE.test(reply)) && webSearchEntry?.private === true) {
              try {
                const { output: searchOut } = await skillsManager.runSkill('web_search', { query: message, message }, this.config);
                const dataStr = JSON.stringify(searchOut, null, 2).slice(0, 5000);
                const retryReply = (await this._llmChat(
                  [
                    { role: 'system', content: 'You are a helpful assistant. Answer using the web search results provided. Write in clear Markdown. Be specific and cite sources.' },
                    { role: 'user', content: `Web search results:\n${dataStr}\n\nUser question: ${message}` },
                  ],
                  { model: selModel, timeoutMs: 40_000 },
                )) || reply;
                return res.end(JSON.stringify({ type: 'chat', message: say(retryReply), skill: 'web_search' }));
              } catch { /* fall through to original reply */ }
            }

            return res.end(JSON.stringify({ type: 'chat', message: say(reply) }));
          } catch (err) {
            const isUnavailable = err.name === 'AbortError' || err.name === 'TimeoutError'
              || (err.message || '').toLowerCase().includes('timeout')
              || (err.message || '').toLowerCase().includes('abort')
              || (err.message || '').toLowerCase().includes('connect');
            // Private mode does not relay to a peer and does not call an external provider.
            // A diagnosed backend fault (e.g. a CPU without AVX2) is not a transient
            // outage — say so instead of telling the user to try again shortly.
            let fault = null;
            try { fault = (await getQvacModels())?.backendFault?.() || null; } catch { /* not loaded */ }

            const fallback = fault
              ? `Local inference can't run on this machine: ${fault.message}. ${fault.hint}`
              : isUnavailable
              ? (isPrivate
                  ? 'Local LLM is unavailable. Private mode keeps this conversation on your device only — switch to Public to allow a peer miner or configured AI provider to answer instead.'
                  : 'Local LLM is unavailable and no peer miner or configured AI provider could be reached. Try again shortly.')
              : 'Something went wrong. Please try again.';
            res.end(JSON.stringify({ type: 'chat', message: say(fallback) }));
          }
        });
        return;
      }

      // Embeddings follow the same unpaid-call rule as /chat/ask: private:true
      // from localhost, otherwise 402 and the model is not run.
      if (req.method === 'POST' && url.pathname === '/embed/ask') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const parsed = JSON.parse(body || '{}');
            const embedRefusal = unpaidModelCallRefusal({
              local: isTrulyLocalRequest(req),
              isPrivate: parsed.private === true,
            });
            if (embedRefusal) {
              res.statusCode = embedRefusal.status;
              return res.end(JSON.stringify({ error: embedRefusal.error, code: embedRefusal.code }));
            }
            const { texts, model } = parsed;
            const items = Array.isArray(texts) ? texts : [];
            if (!items.length || items.some(t => typeof t !== 'string' || !t)) {
              res.statusCode = 400;
              return res.end(JSON.stringify({ error: 'texts must be a non-empty array of non-empty strings' }));
            }
            const qvac = await getQvacModels();
            if (!qvac || typeof qvac.embed !== 'function') {
              res.statusCode = 503;
              return res.end(JSON.stringify({ error: 'Embeddings are not available on this node' }));
            }
            const embeddings = [];
            for (const text of items) {
              const e = await qvac.embed(text, model ? { model } : {});
              if (e == null) {
                res.statusCode = 503;
                return res.end(JSON.stringify({ error: 'Embedding generation produced no output' }));
              }
              embeddings.push(e);
            }
            res.end(JSON.stringify({ embeddings }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/skills/propose') {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const payload = JSON.parse(body);
            const { manifest, code, context, authorSignature, requesterAddress } = payload;
            const isPrivate = !!payload.private;
            if (!manifest?.id) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'manifest.id required' })); }

            // Public proposals cost SKILL_PROPOSE_FEE_DAI (escrowed for code_audit)
            const PROPOSE_FEE = SKILL_PROPOSE_FEE_UDAI;
            if (!isPrivate) {
              if (!requesterAddress) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: `requesterAddress required to pay the ${SKILL_PROPOSE_FEE_DAI} DAI proposal fee` }));
              }
              const balance = this.walletManager.getBalance(requesterAddress);
              if (balance < PROPOSE_FEE) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: 'Insufficient balance', balance, required: PROPOSE_FEE }));
              }
              const ok = this.walletManager.debit(requesterAddress, PROPOSE_FEE);
              if (!ok) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: 'Balance deduction failed' }));
              }
            }

            if (isPrivate) {
              // Private: store locally only — no gossip, no fee, no audit
              skillsManager.addPrivateSkill(manifest, code, context);
              return res.end(JSON.stringify({ ok: true, skillId: manifest.id, private: true }));
            }

            // Public proposal with code: publish as a code_audit network job so any miner can
            // run the audit and earn the proposal fee.  The skill is only broadcast after the
            // auditing miner returns a safe verdict.
            if (code) {
              const auditJobId = `audit-${manifest.id}-${Date.now()}`;
              const auditJob = {
                id:               auditJobId,
                type:             'skill',
                skillId:          'code_audit',
                payload:          { manifest, code, context, _isProposalAudit: true, proposerAddress: requesterAddress, authorSignature },
                fee:              PROPOSE_FEE,
                maxBudget:        PROPOSE_FEE,
                requesterAddress,
                source:           'network',
                createdAt:        Date.now(),
              };
              this._recordJob(auditJob); // also adds to jobQueue internally
              // Fee already debited above — set escrow manually so settlement can credit the auditing miner
              this.escrow.set(auditJobId, { amount: PROPOSE_FEE, requesterAddress, minerAddress: this.config.wallet });
              this._appliedEscrowJobIds.add(auditJobId); // prevent replay double-debit
              // Gossip the audit job so network miners compete (unlike ordinary skill jobs)
              this.gossip.publish('new-job', auditJob).catch(() => {});
              // Store pending proposal — completed by the auditing miner (possibly this node)
              this._pendingProposals.set(auditJobId, { manifest, code, context, authorSignature, proposerAddress: requesterAddress });
              // Fire local compute in background (this node competes too)
              setImmediate(() => this._processJobInBackground(auditJob).catch(() => {}));
              return res.end(JSON.stringify({ pending: true, jobId: auditJobId, skillId: manifest.id, message: `Skill submitted for network security audit. ${SKILL_PROPOSE_FEE_DAI} DAI escrowed. Result will be broadcast once an auditing miner completes the job.` }));
            }

            // No sandboxed code (context-only skill) — publish immediately
            const transition = { type: 'skill-proposed', manifest, code, context, authorSignature, proposerAddress: requesterAddress || null, txHash: `skill-${manifest.id}-${Date.now()}`, trusted: true };
            // Audit fee goes to this miner since we're approving instantly (no LLM work required)
            this.walletManager.credit(this.config.wallet, PROPOSE_FEE);
            this.pendingBrainTransitions.push(transition);
            skillsManager.processTransition(transition);
            this.gossip.publish('skill-proposed', transition).catch(() => {});
            return res.end(JSON.stringify({ ok: true, skillId: manifest.id, private: false }));
          } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
        });
        return;
      }

      // ── Publish a private skill: POST /api/skills/:skillId/publish ────────────
      const skillPublishMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/publish$/);
      if (req.method === 'POST' && skillPublishMatch) {
        const skillId = decodeURIComponent(skillPublishMatch[1]);
        try {
          const transition = skillsManager.publishSkill(skillId);
          this.pendingBrainTransitions.push(transition);
          this.gossip.publish('skill-proposed', transition).catch(() => {});
          return res.end(JSON.stringify({ ok: true, skillId }));
        } catch (e) { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); }
        return;
      }

      // ── Skill stakes: GET /api/skills/:skillId/stakes ────────────────────────
      const skillStakesMatch = url.pathname.match(/^\/api\/skills\/([^/]+)\/stakes$/);
      if (req.method === 'GET' && skillStakesMatch) {
        const skillId = decodeURIComponent(skillStakesMatch[1]);
        const info = this._skillStakes.get(skillId) || { total: 0, stakers: new Map() };
        const stakers = Array.from((info.stakers || new Map()).entries()).map(([address, amount]) => ({ address, amount }));
        return res.end(JSON.stringify({ skillId, total: info.total || 0, stakers }));
      }

      // Graduation stake is gone. These routes must not move a balance or emit skill-graduated.
      const skillStakeGone = url.pathname.match(/^\/api\/skills\/([^/]+)\/(stake|unstake)$/);
      if (req.method === 'POST' && skillStakeGone) {
        res.statusCode = 410;
        res.end(JSON.stringify({ error: 'Skill graduation is removed' }));
        return;
      }

      // Old Proof-of-Human signal list. Nothing reads a live set anymore.
      if (req.method === 'GET' && url.pathname === '/methods') {
        res.end('[]');
        return;
      }

      // ── Chain serving (peer-to-peer sync) ────────────────────────────────────
      if (req.method === 'GET' && url.pathname === '/chain/tip') {
        const tip = this.chain[this.chain.length - 1];
        if (!tip) { res.statusCode = 404; res.end(JSON.stringify({ error: 'no chain' })); return; }
        res.end(JSON.stringify({ height: tip.height, hash: tip.getHashSync(), timestamp: tip.timestamp, chainWork: tip.chainWork || '0' }));
        return;
      }

      if (req.method === 'GET' && url.pathname === '/chain/blocks') {
        const from = parseInt(url.searchParams.get('from') || '0', 10);
        let to = parseInt(url.searchParams.get('to') || String(this.chain[this.chain.length - 1]?.height ?? 0), 10);
        if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid from/to range' }));
          return;
        }
        const limit = 500;
        if (to - from + 1 > limit) to = from + limit - 1;
        const blocks = blocksOnTipPath(this.chain, from, to)
          .map(b => b.toJSON ? b.toJSON() : b);
        res.end(JSON.stringify(blocks));
        return;
      }

      // ── Blockchain Explorer API ──────────────────────────────────────────────────

      // GET /api/search/suggest?q=...&wallet=... — chat autocomplete from blockchain history
      if (req.method === 'GET' && url.pathname === '/api/search/suggest') {
        const q = url.searchParams.get('q') || '';
        const wallet = url.searchParams.get('wallet') || url.searchParams.get('address') || '';
        // Fetch a wider pool than we'll show — the final top-3 is picked by star
        // rating, not raw relevance, so narrowing before rating-filtering would
        // throw away suggestions that might outrank the ones kept.
        const MAX_SUGGESTIONS = 3;
        const fetchLimit = Math.min(20, Math.max(parseInt(url.searchParams.get('limit') || '8', 10), 12));
        void (async () => {
          if (this.chatHistorySearch?.enabled) await this.chatHistorySearch.init();
          const result = this.chatHistorySearch?.enabled
            ? await this.chatHistorySearch.suggest({ q, wallet: wallet || null, limit: fetchLimit })
            : { suggestions: [], engine: 'disabled' };
          // Rank by star rating — a reply the asker rated 1-2★ is a bad shortcut to
          // offer again, so it's dropped rather than just sorted low. Unrated
          // replies (no feedback yet) are kept, ranked after any rated ones.
          const ranked = (result.suggestions || [])
            .map(s => ({ ...s, stars: feedbackStore.getByJob(s.jobId)?.stars ?? null }))
            .filter(s => s.stars == null || s.stars >= 3)
            .sort((a, b) => (b.stars ?? -1) - (a.stars ?? -1))
            .slice(0, MAX_SUGGESTIONS);
          res.end(JSON.stringify({ ...result, suggestions: ranked }));
        })().catch(e => { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); });
        return;
      }

      // GET /api/search/history-match?q=... — find prior reply for a repetitive prompt
      if (req.method === 'GET' && url.pathname === '/api/search/history-match') {
        const q = url.searchParams.get('q') || '';
        const wallet = url.searchParams.get('wallet') || url.searchParams.get('address') || '';
        const minScore = parseFloat(url.searchParams.get('minScore') || '0.82');
        if (!q.trim()) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'q required' })); }
        void (async () => {
          if (this.chatHistorySearch?.enabled) await this.chatHistorySearch.init();
          const match = this.chatHistorySearch?.enabled
            ? await this.chatHistorySearch.matchRepetitive({ q, wallet: wallet || null, minScore })
            : null;
          res.end(JSON.stringify({ match }));
        })().catch(e => { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); });
        return;
      }

      // GET /api/explorer/accounts — balance DHT: address, balance, last tx, tx count.
      if (req.method === 'GET' && url.pathname === '/api/explorer/accounts') {
        const live = this.txLedger ? listAccounts(accountsFromLedger(this.txLedger)) : null;
        const accounts = live && live.length ? live : (this.accountBook?.list() || []);
        return res.end(JSON.stringify({ accounts }));
      }

      // GET /api/explorer/qr?text=dai… — the address as a code, for Share.
      if (req.method === 'GET' && url.pathname === '/api/explorer/qr') {
        const text = (url.searchParams.get('text') || '').trim();
        if (!qrTextAllowed(text)) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'text must be a dai address, a join link, or a cluster code' })); }
        qrDataUrl(text).then((dataUrl) => {
          res.end(JSON.stringify({ dataUrl }));
        }).catch((e) => {
          res.statusCode = 500;
          res.end(JSON.stringify({ error: e.message }));
        });
        return;
      }

      if (handleSpaceHttp(req, res, url, {
        dataDir: this.chainStore?.dataDir,
        isLocal: isTrulyLocalRequest(req),
        wallet: this.config.daiWallet || this.config.wallet,
        root: getBrainDataDir(),
        peers: () => this._getComputePeers().catch(() => []),
        price: (tokens, currency) => {
          const quoted = feeForLive(tokens, currency, { orderStore: this.p2pOrderStore, config: this.config });
          if (quoted.unavailable) return quoted;
          return { raw: quoted.raw, display: quoted.display };
        },
        findTx: (hash) => {
          const pending = (this.txMempool?.getPending?.(1000) || []).find(tx => tx.txHash === hash);
          if (pending) return pending;
          return this.txIndex?.get?.(hash) || null;
        },
        notifyTask: (peer, task) => fetch(`${String(peer).replace(/\/$/, '')}/api/space/task`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ task }),
          signal: AbortSignal.timeout(1500),
        }).then(r => r.ok).catch(() => false),
        complete: (prompt) => this._llmChat(
          [{ role: 'user', content: prompt }],
          { timeoutMs: 8000 },
        ).catch(() => ''),
        runIdentity: (address, chain) => import('./compute/dai-adapter.js').then(mod =>
          mod.computeVerdictWithExistingDai({ address, chains: [chain] }, this.config || {})),
      })) return;

      // POST /api/space/presence — several devices can stand in one space.
      if (req.method === 'POST' && url.pathname === '/api/space/presence') {
        let body = '';
        req.on('data', c => { body += c; if (body.length > 4096) req.destroy(); });
        req.on('end', () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const others = joinSpace(payload);
            res.end(JSON.stringify({ others }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // GET /api/explorer/blocks?page=0&limit=20 — recent blocks
      if (req.method === 'GET' && url.pathname === '/api/explorer/blocks') {
        const limit = Math.min(50, parseInt(url.searchParams.get('limit') || '20', 10));
        const page  = Math.max(0, parseInt(url.searchParams.get('page') || '0', 10));
        const total = this.chain.length;
        const start = Math.max(0, total - 1 - page * limit);
        const end   = start + limit;
        const blocks = this.chain.slice(Math.max(0, start - limit + 1), end + 1).reverse().map(b => {
          const bj = b.toJSON ? b.toJSON() : { ...b };
          return {
            height:    bj.height,
            hash:      b.getHashSync ? b.getHashSync() : (bj.hash || ''),
            timestamp: bj.timestamp,
            miner:     bj.minerWallet,
            txCount:   (bj.transactions || []).length,
            jobCount:  (bj.jobResults || []).length,
            reward:    bj.coinbaseReward || 0,
          };
        });
        return res.end(JSON.stringify({ blocks, total, page, limit }));
      }

      // GET /api/explorer/block/:height
      const explorerBlockMatch = url.pathname.match(/^\/api\/explorer\/block\/(\d+)$/);
      if (req.method === 'GET' && explorerBlockMatch) {
        const height = parseInt(explorerBlockMatch[1], 10);
        const block  = this.chain[height];
        if (!block) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'block not found' })); }
        const bj = block.toJSON ? block.toJSON() : { ...block };
        return res.end(JSON.stringify({ ...bj, hash: block.getHashSync ? block.getHashSync() : '' }));
      }

      // GET /api/explorer/search?q=address_or_hash
      if (req.method === 'GET' && url.pathname === '/api/explorer/search') {
        const q = (url.searchParams.get('q') || '').trim();
        if (!q) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'q required' })); }

        // Check if it looks like a tx hash (64 hex chars) or block height (all digits)
        if (/^\d+$/.test(q)) {
          // Block height lookup
          const height = parseInt(q, 10);
          const block  = this.chain[height];
          if (block) {
            const bj = block.toJSON ? block.toJSON() : { ...block };
            return res.end(JSON.stringify({ type: 'block', block: { ...bj, hash: block.getHashSync ? block.getHashSync() : '' } }));
          }
        }

        if (/^[0-9a-fA-F]{60,}$/.test(q)) {
          // Tx hash or block hash — scan recent blocks
          const searchLen = Math.min(this.chain.length, 1000);
          for (let i = this.chain.length - 1; i >= this.chain.length - searchLen; i--) {
            const block = this.chain[i];
            const bj = block.toJSON ? block.toJSON() : { ...block };
            const blockHash = block.getHashSync ? block.getHashSync() : '';
            if (blockHash === q) {
              return res.end(JSON.stringify({ type: 'block', block: { ...bj, hash: blockHash } }));
            }
            const tx = (bj.transactions || []).find(t => t.hash === q || t.txHash === q);
            if (tx) {
              return res.end(JSON.stringify({ type: 'tx', tx, block: { height: bj.height, hash: blockHash, timestamp: bj.timestamp } }));
            }
          }
          return res.end(JSON.stringify({ type: 'notfound', q }));
        }

        // Address lookup.
        // Read the canonical chain ledger, not walletManager — the latter loads
        // ~/.dai-miner/wallets/<address>.json and so returns 0 for every address
        // this node does not itself hold keys for, which is nearly every address
        // a visitor looks up. /api/wallet/balance already uses the ledger, which
        // is why the two endpoints disagreed.
        const balance = this._confirmedBalance(q);
        const assetsHeld = this._confirmedAssets(q);
        const assets = {};
        for (const [t, raw] of Object.entries(assetsHeld)) {
          assets[t] = { raw, display: assetFromRaw(t, raw) };
        }
        const entries = (this.balanceJournal?._entries || [])
          .filter(e => e.address === q)
          .slice(-50)
          .reverse()
          .map(e => ({
            height:  e.height,
            delta:   e.delta,
            txHash:  e.txHash,
            ts:      e.ts,
            label:   e.delta > 0 ? (e.txHash?.startsWith('reward-') || e.txHash?.startsWith('coinbase') ? 'Mining reward' : 'Received') : 'Sent',
          }));
        const jobCtx = this._getWalletJobContext(q, 10);
        return res.end(JSON.stringify({ type: 'address', address: q, balance, assets, entries, jobs: jobCtx.jobs, latestSkillMemory: jobCtx.latestSkillMemory }));
      }

      // ── MCP status (/api/mcp/status) — configured servers + connected tools ──
      if (req.method === 'GET' && url.pathname === '/api/mcp/status') {
        return res.end(JSON.stringify({
          servers: this.mcp?.status?.() || [],
          tools: this.mcp?.listTools?.() || [],
          builtin: this.mcp?.builtinStatus?.() || { enabled: this.config.mcpBuiltin?.enabled !== false, tools: [] },
        }));
      }

      // ── MCP catalog (address book) ──────────────────────────────────────────
      {
        const catMatch = url.pathname.match(/^\/api\/mcp\/catalog(?:\/(.+))?$/);
        if (req.method === 'GET' && catMatch) {
          const cards = this.mcp?.listCards?.() || [];
          const id = catMatch[1] ? decodeURIComponent(catMatch[1]) : null;
          if (id) {
            const card = cards.find(c => c.id === id || c.qualified === id || `${c.mcpId}__${c.tool}` === id);
            if (!card) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'not found' })); }
            return res.end(JSON.stringify({ card }));
          }
          const q = url.searchParams.get('q') || url.searchParams.get('query') || '';
          const hits = q ? searchCards(cards, q, Number(url.searchParams.get('k')) || 20) : cards;
          return res.end(JSON.stringify({ cards: hits, count: hits.length }));
        }
      }

      // ── MCP execute (local or peer-dispersed builtin calls) ─────────────────
      if (req.method === 'POST' && url.pathname === '/api/mcp/execute') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', async () => {
          try {
            const payload = body ? JSON.parse(body) : {};
            const server = payload.server;
            const tool = payload.tool;
            const args = payload.arguments || payload.args || {};
            await this._initMcp();
            const listed = (this.mcp?.listTools?.() || []).find(t =>
              (server && t.server === server && t.tool === tool) || t.name === tool || t.name === `${server}__${tool}`
            );
            if (!listed) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'unknown tool' })); }
            // HTTP execute is localhost-only (nginx-aware). Builtin tools such as
            // onion-search still run inside a paid /job on this process; they are
            // not a free public proxy.
            if (!isTrulyLocalRequest(req)) {
              res.statusCode = 403;
              return res.end(JSON.stringify({ error: 'MCP execute is restricted to localhost. Use a paid job to run tools.' }));
            }
            const result = await this.mcp.callTool(listed.name, args, { local: isTrulyLocalRequest(req) });
            return res.end(JSON.stringify({ result, via: listed.server, source: listed.source }));
          } catch (e) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: e.message }));
          }
        });
        return;
      }

      // ── Programs and the per-launch state API. State routes need the launch token.
      if (handleProgramHttp(req, res, {
        root: getBrainDataDir(),
        url,
        isLocal: isTrulyLocalRequest(req),
        tokens: this._programLaunchTokens || (this._programLaunchTokens = new Set()),
        logs: this._programLogs || (this._programLogs = new Map()),
        owner: this.config?.wallet || null,
        host: this.config?.wallet || 'local',
        unityMcp: () => this._unityMcpIds(),
        verify: (signed, bytes) => this._verifyProgramOp(signed, bytes),
        deriveAddress: (pub) => Wallet.deriveAddressFromSigningKey(pub),
        getAllowances: () => {
          try { return this._allowances()?.list?.() || []; }
          catch { return []; }
        },
        spawn: ({ id }) => { this._spawnProgramFile(id); },
        fetchArtifact: (record) => { this._fetchProgramArtifact(record).catch(() => {}); },
        // Same 0.01 DAI as a context-only skill: debit the publisher, credit this miner.
        // Callers that omit debitPublish (unit tests) publish with no charge.
        debitPublish: (body) => {
          const requesterAddress = String(body?.requesterAddress || '');
          const fee = SKILL_PROPOSE_FEE_UDAI;
          if (!requesterAddress) {
            return { ok: false, status: 402, error: `requesterAddress required to pay the ${SKILL_PROPOSE_FEE_DAI} DAI publish fee` };
          }
          const balance = this.walletManager.getBalance(requesterAddress);
          if (balance < fee) {
            return { ok: false, status: 402, error: 'Insufficient balance', balance, required: fee };
          }
          if (!this.walletManager.debit(requesterAddress, fee)) {
            return { ok: false, status: 402, error: 'Balance deduction failed' };
          }
          try {
            this.walletManager.credit(this.config.wallet, fee);
          } catch (err) {
            this.walletManager.credit(requesterAddress, fee);
            return { ok: false, status: 402, error: err.message || 'Balance deduction failed' };
          }
          return { ok: true };
        },
        refundPublish: (body) => {
          const requesterAddress = String(body?.requesterAddress || '');
          const fee = SKILL_PROPOSE_FEE_UDAI;
          if (!requesterAddress) return;
          if (!this.walletManager.debit(this.config.wallet, fee)) return;
          this.walletManager.credit(requesterAddress, fee);
        },
        onPublish: (record) => { this.gossip?.publish('program-published', record).catch(() => {}); },
        onOp: (op) => { this.gossip?.publish('program-op', op).catch(() => {}); },
      })) return;

      // ── File-picker datasets (original bytes + sidecar, not Hugging Face) ──
      {
        const brainDir = getBrainDataDir();
        if (brainDir && handleLocalDataset(req, res, {
          root: brainDir,
          url,
          isLocal: isTrulyLocalRequest(req),
          torrentBin: this.config?.torrentBin || process.env.DAI_TORRENT_BIN || null,
          debitPublish: (body) => {
            const requesterAddress = String(body?.requesterAddress || '');
            const fee = SKILL_PROPOSE_FEE_UDAI;
            if (!requesterAddress) {
              return { ok: false, status: 402, error: `requesterAddress required to pay the ${SKILL_PROPOSE_FEE_DAI} DAI publish fee` };
            }
            const balance = this.walletManager.getBalance(requesterAddress);
            if (balance < fee) return { ok: false, status: 402, error: 'Insufficient balance', balance, required: fee };
            if (!this.walletManager.debit(requesterAddress, fee)) {
              return { ok: false, status: 402, error: 'Balance deduction failed' };
            }
            try { this.walletManager.credit(this.config.wallet, fee); }
            catch (err) {
              this.walletManager.credit(requesterAddress, fee);
              return { ok: false, status: 402, error: err.message || 'Balance deduction failed' };
            }
            return { ok: true };
          },
          refundPublish: (body) => {
            const requesterAddress = String(body?.requesterAddress || '');
            const fee = SKILL_PROPOSE_FEE_UDAI;
            if (!requesterAddress) return;
            if (!this.walletManager.debit(this.config.wallet, fee)) return;
            this.walletManager.credit(requesterAddress, fee);
          },
        })) return;
      }

      // ── Dataset serving (/api/dataset, /api/dataset/:file) ───────────────────
      {
        const brainDir = getBrainDataDir();
        if (brainDir && serveDataset(req, res, brainDir)) return;
      }

      // ── HF dataset peer serving (/api/hf-dataset/:id/manifest, /:id/file/:name) ──
      {
        const brainDir = getBrainDataDir();
        if (brainDir && serveHfDataset(req, res, brainDir)) return;
      }

      // ── HF dataset management (list / delete / download) ─────────────────────
      if (req.method === 'GET' && url.pathname === '/api/hf-dataset') {
        const brainDir = getBrainDataDir();
        return res.end(JSON.stringify({ datasets: brainDir ? hfDatasetManager.listInstalled(brainDir) : [] }));
      }

      {
        const delMatch = url.pathname.match(/^\/api\/hf-dataset\/([^/]+)$/);
        if (req.method === 'DELETE' && delMatch) {
          if (!isTrulyLocalRequest(req)) {
            res.statusCode = 403;
            return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
          }
          const brainDir = getBrainDataDir();
          const datasetId = decodeURIComponent(delMatch[1]);
          if (brainDir) hfDatasetManager.deleteDataset(brainDir, datasetId);
          return res.end(JSON.stringify({ ok: true }));
        }
      }

      {
        const dlMatch = url.pathname.match(/^\/api\/hf-dataset\/([^/]+)\/download$/);
        if (req.method === 'POST' && dlMatch) {
          const datasetId = decodeURIComponent(dlMatch[1]);
          const brainDir = getBrainDataDir();
          if (!brainDir) { res.statusCode = 500; res.end(JSON.stringify({ error: 'brain data dir unavailable' })); return; }
          (async () => {
            try {
              let manifest;
              try {
                manifest = await hfDatasetManager.installFromHuggingFace(brainDir, datasetId);
              } catch (hfErr) {
                // Hugging Face unreachable/unavailable — fall back to a peer that already has it.
                const peers = await this._getComputePeers();
                manifest = await pullHfDatasetFromPeer(peers, brainDir, datasetId);
                if (!manifest) throw hfErr;
              }
              res.end(JSON.stringify({ ok: true, manifest }));
            } catch (e) {
              res.statusCode = 502;
              res.end(JSON.stringify({ error: e.message }));
            }
          })();
          return;
        }
      }

      // ── HF generation-model management (list / delete / declare installed) ───
      // See hf-model-manager.js: this records a declared capability (the
      // operator runs the actual generation pipeline outside this codebase),
      // not a weight download — unlike /api/hf-dataset's download endpoint.
      if (req.method === 'GET' && url.pathname === '/api/hf-model') {
        const brainDir = getBrainDataDir();
        return res.end(JSON.stringify({ models: brainDir ? hfModelManager.listInstalled(brainDir) : [] }));
      }

      {
        const delMatch = url.pathname.match(/^\/api\/hf-model\/([^/]+)$/);
        if (req.method === 'DELETE' && delMatch) {
          if (!isTrulyLocalRequest(req)) {
            res.statusCode = 403;
            return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
          }
          const brainDir = getBrainDataDir();
          const modelId = decodeURIComponent(delMatch[1]);
          if (brainDir) hfModelManager.deleteModel(brainDir, modelId);
          return res.end(JSON.stringify({ ok: true }));
        }
      }

      {
        const installMatch = url.pathname.match(/^\/api\/hf-model\/([^/]+)\/install$/);
        if (req.method === 'POST' && installMatch) {
          if (!isTrulyLocalRequest(req)) {
            res.statusCode = 403;
            return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
          }
          const modelId = decodeURIComponent(installMatch[1]);
          const brainDir = getBrainDataDir();
          if (!brainDir) { res.statusCode = 500; res.end(JSON.stringify({ error: 'brain data dir unavailable' })); return; }
          (async () => {
            try {
              let pipelineTag;
              try {
                const raw = await readLimitedBody(req, 4 * 1024);
                pipelineTag = raw ? JSON.parse(raw).pipelineTag : undefined;
              } catch { /* no/invalid body — fall back to the Hugging Face lookup */ }
              const manifest = await hfModelManager.registerInstalled(brainDir, modelId, { pipelineTag });
              res.end(JSON.stringify({ ok: true, manifest }));
            } catch (e) {
              res.statusCode = 502;
              res.end(JSON.stringify({ error: e.message }));
            }
          })();
          return;
        }
      }

      // ── Cached profile by address (/profile/:address) ─────────────────────────
      // Returns the enriched profile from the most recent completed job for this
      // address. Frontend calls this after a decentralized scan for the profile card.
      const profileMatch = url.pathname.match(/^\/profile\/([^/]+)$/);
      if (req.method === 'GET' && profileMatch) {
        const address = decodeURIComponent(profileMatch[1]);
        const jobs = this.jobResults ? Array.from(this.jobResults.values()) : [];
        const rec = jobs
          .filter(r => r.job?.payload?.address === address && r.status === 'done' && r.result?.profile)
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
        if (rec?.result?.profile) {
          return res.end(JSON.stringify(rec.result.profile));
        }
        res.statusCode = 404;
        return res.end(JSON.stringify({ error: 'No profile cached for this address' }));
      }

      // ── Pairing relay (/api/pair/*) ───────────────────────────────────────────
      // Rendezvous for a browser that holds no signing key and the wallet or node
      // that does. Payloads are sealed to the session key, so this node only ever
      // moves opaque bytes. See src/network/pairing-relay.js.
      const pairMatch = url.pathname.match(/^\/api\/pair\/([^/]+)$/);
      if (pairMatch) {
        const topic = pairMatch[1];

        if (req.method === 'GET') {
          const since = Number(url.searchParams.get('since') || 0) || 0;
          const wait = Number(url.searchParams.get('wait') || 25000) || 0;
          // A side never receives its own writes back, so both ends can poll the
          // same topic without echoing themselves.
          const as = url.searchParams.get('as') === 'signer' ? 'signer' : 'browser';
          this.pairingRelay.wait(topic, since, wait, as).then(result => {
            if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
            res.end(JSON.stringify(result));
          }).catch(e => { res.statusCode = 500; res.end(JSON.stringify({ error: e.message })); });
          return;
        }

        if (req.method === 'POST') {
          let raw = '';
          let tooBig = false;
          req.on('data', c => {
            raw += c;
            // Reject oversized bodies while streaming — waiting for 'end' would
            // let an unauthenticated caller buffer unbounded memory first.
            if (raw.length > PAIRING_LIMITS.MAX_PAYLOAD_BYTES * 2) {
              tooBig = true;
              res.statusCode = 413;
              res.end(JSON.stringify({ error: 'payload too large' }));
              req.destroy();
            }
          });
          req.on('end', () => {
            if (tooBig) return;
            try {
              const { from, payload, close } = JSON.parse(raw || '{}');
              if (close) return res.end(JSON.stringify(this.pairingRelay.close(topic)));
              const result = this.pairingRelay.publish(topic, from, payload);
              if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
              res.end(JSON.stringify(result));
            } catch (e) {
              res.statusCode = 400;
              res.end(JSON.stringify({ error: e.message }));
            }
          });
          return;
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/pair-stats') {
        return res.end(JSON.stringify(this.pairingRelay.stats()));
      }

      // ── P2P Exchange API (/api/p2p/*) ─────────────────────────────────────────

      // Helper: read + parse body
      const readBody = () => readLimitedBody(req, 64 * 1024).then((raw) => JSON.parse(raw || '{}'));

      // Helper: verify that caller owns `address` by checking their ed25519 signature
      // over JSON.stringify({address, timestamp, ...actionFields}) using signingPublicKey.
      const verifyP2PAuth = (address, signingPublicKey, signature, payloadObj) => {
        if (!signingPublicKey || !signature) return { error: 'missing auth fields' };
        const canonical = Wallet.deriveAddressFromSigningKey(signingPublicKey);
        if (!canonical) return { error: 'invalid signing public key' };
        const boundAddress = canonical;
        if (Math.abs(Date.now() - (payloadObj.timestamp || 0)) > 5 * 60 * 1000) return { error: 'request expired' };
        const payloadStr = JSON.stringify({ ...payloadObj, address: boundAddress });
        if (!Wallet.verifySignature(signingPublicKey, payloadStr, signature)) {
          // Retry with the address the client actually sent (pre-migration wallets)
          const altPayload = JSON.stringify({ ...payloadObj, address: address || boundAddress });
          if (!Wallet.verifySignature(signingPublicKey, altPayload, signature)) {
            return { error: 'invalid signature' };
          }
        }
        const stored = this.walletManager.resolveWallet(boundAddress, signingPublicKey)
          || (address ? this.walletManager.resolveWallet(address, signingPublicKey) : null);
        if (!stored) return { error: 'wallet not found on this node; restart the miner to migrate your wallet' };
        const storedKey = stored.signingPublicKey?.trim().replace(/\r\n/g, '\n');
        const reqKey = signingPublicKey.trim().replace(/\r\n/g, '\n');
        if (storedKey && storedKey !== reqKey) {
          return { error: 'signing key mismatch' };
        }
        return { address: boundAddress };
      };

      // GET /api/p2p/currencies — supported quote currencies + on-chain assets.
      // `currencies` kept for legacy clients (off-chain quotes only).
      if (req.method === 'GET' && url.pathname === '/api/p2p/currencies') {
        return res.end(JSON.stringify({
          currencies: QUOTE_CURRENCIES,
          quote: QUOTE_CURRENCIES,
          onchain: ONCHAIN_ASSETS,
          baseAssets: ONCHAIN_ASSETS,
        }));
      }

      // GET /api/p2p/markets — pair list + last (book mid) + 24h change (null until history).
      // Optional ?pair=BASE-QUOTE (e.g. KGST-USDT-TRC20).
      if (req.method === 'GET' && url.pathname === '/api/p2p/markets') {
        const pair = url.searchParams.get('pair') || undefined;
        const result = this.p2pOrderStore.listMarkets({
          pair,
          base: url.searchParams.get('base') || undefined,
          quote: url.searchParams.get('quote') || undefined,
          hasBook: url.searchParams.get('hasBook') === '1',
          limit: url.searchParams.get('limit') || undefined,
          cursor: url.searchParams.get('cursor') || undefined,
        });
        if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
        if (this.p2pPriceHistory && result.markets) {
          for (const m of result.markets) {
            m.change24h = this.p2pPriceHistory.change24h(m.pair, m.last);
          }
        }
        return res.end(JSON.stringify(result));
      }

      // GET /api/p2p/candles — mid-price snapshot OHLC. ?pair=BASE-QUOTE or
      // ?quoteCurrency= (+ optional ?baseAsset=DAI). interval=1m|1h|1d, limit<=1000.
      if (req.method === 'GET' && url.pathname === '/api/p2p/candles') {
        let baseAsset = url.searchParams.get('baseAsset') || 'DAI';
        let quoteCurrency = url.searchParams.get('quoteCurrency');
        const pairParam = url.searchParams.get('pair');
        if (pairParam) {
          const parsed = parsePair(pairParam);
          if (!parsed) { res.statusCode = 400; return res.end(JSON.stringify({ error: `unknown pair: ${pairParam}` })); }
          baseAsset = parsed.baseAsset;
          quoteCurrency = parsed.quoteCurrency;
        }
        if (!quoteCurrency) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'quoteCurrency or pair is required' })); }
        const interval = url.searchParams.get('interval') || '1h';
        if (!['1m', '1h', '1d'].includes(interval)) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: 'interval must be 1m, 1h, or 1d' }));
        }
        let limit = Number(url.searchParams.get('limit') || 200);
        if (!Number.isFinite(limit)) limit = 200;
        limit = Math.min(Math.max(1, Math.floor(limit)), 1000);
        const pair = `${baseAsset}-${quoteCurrency}`;
        const candles = this.p2pPriceHistory
          ? this.p2pPriceHistory.candles(pair, interval, limit)
          : [];
        return res.end(JSON.stringify({
          pair,
          interval,
          source: 'mid-price-snapshots',
          candles,
        }));
      }

      // GET /api/p2p/price — reference price for a (baseAsset, quoteCurrency) pair,
      // derived ONLY from the best open P2P order(s). ?quoteCurrency= for a single
      // quote, ?baseAsset= to price a stablecoin (default DAI), omit for a map.
      if (req.method === 'GET' && url.pathname === '/api/p2p/price') {
        const quoteCurrency = url.searchParams.get('quoteCurrency') || null;
        const baseAsset     = url.searchParams.get('baseAsset') || 'DAI';
        return res.end(JSON.stringify({
          dai: this.p2pOrderStore.getReferencePrice(quoteCurrency, baseAsset),
          note: 'On-chain assets have no fixed price — the market (best P2P order) defines it.',
        }));
      }

      // GET /api/p2p/orders — list open orders (filters: side, quoteCurrency, baseAsset, pair)
      if (req.method === 'GET' && url.pathname === '/api/p2p/orders') {
        const side          = url.searchParams.get('side') || undefined;
        let quoteCurrency   = url.searchParams.get('quoteCurrency') || undefined;
        let baseAsset       = url.searchParams.get('baseAsset') || undefined;
        const status        = url.searchParams.get('status') || 'open';
        const pair          = url.searchParams.get('pair');
        if (pair) {
          const parsed = parsePair(pair);
          if (!parsed) { res.statusCode = 400; return res.end(JSON.stringify({ error: `unknown pair: ${pair}` })); }
          baseAsset = parsed.baseAsset;
          quoteCurrency = parsed.quoteCurrency;
        }
        const orders = this.p2pOrderStore.listOrders({ side, quoteCurrency, baseAsset, status });
        return res.end(JSON.stringify({ orders }));
      }

      // GET /api/p2p/orders/my?address=xxx — my orders
      if (req.method === 'GET' && url.pathname === '/api/p2p/orders/my') {
        const address = url.searchParams.get('address');
        if (!address) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'address required' })); }
        return res.end(JSON.stringify({ orders: this.p2pOrderStore.listMyOrders(address) }));
      }

      // GET /api/p2p/orders/:id
      const orderDetailMatch = url.pathname.match(/^\/api\/p2p\/orders\/([^/]+)$/);
      if (req.method === 'GET' && orderDetailMatch) {
        const order = this.p2pOrderStore.getOrder(orderDetailMatch[1]);
        if (!order) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'not found' })); }
        return res.end(JSON.stringify({ order }));
      }

      // POST /api/p2p/orders — create order
      if (req.method === 'POST' && url.pathname === '/api/p2p/orders') {
        readBody().then(async body => {
          const { address, signingPublicKey, signature, timestamp, ...orderFields } = body;
          /* Every field that defines the deal is signed.
             Until 0.4.35 only `side` and `daiAmount` were, so `pricePerDAI`,
             `quoteCurrency`, `baseAsset` and `paymentMethods` travelled
             unauthenticated: anything sitting between the maker and this node
             could rewrite the price, or swap the payout address in
             paymentMethods for its own, and the signature still verified. The
             maker had signed "sell 100 DAI" and nothing about what for or to
             whom.

             BREAKING: a client that signs the old two-field payload is now
             rejected. There is deliberately no legacy fallback — accepting one
             would leave the same forgery path open, since the attacker tampers
             with a request the victim signed. Wallet and SDK must ship the new
             payload in the same release. Key order matters: the signer builds
             { address, timestamp, action, ...fields } and re-serialises, so
             this object must list fields in exactly the order clients send. */
          const auth = verifyP2PAuth(address, signingPublicKey, signature, {
            address, timestamp, action: 'create-order',
            side: orderFields.side,
            baseAsset: orderFields.baseAsset || 'DAI',
            quoteCurrency: orderFields.quoteCurrency,
            daiAmount: orderFields.daiAmount,
            pricePerDAI: orderFields.pricePerDAI,
            paymentMethods: orderFields.paymentMethods || [],
            minTrade: orderFields.minTrade ?? 0,
            maxTrade: orderFields.maxTrade ?? null,
            baseDecimals: orderFields.baseDecimals ?? null,
          });
          if (auth.error) { res.statusCode = 401; return res.end(JSON.stringify(auth)); }
          const ownerAddress = auth.address;

          const baseAsset = orderFields.baseAsset || 'DAI';
          // Atomic (on-chain quote) swaps are sell-side only: the maker escrows the
          // base at creation and the taker's quote debits at select — both parties'
          // authorizations exist at the moment funds move. A "buy X with Y" is the
          // same trade expressed as "sell Y for X".
          if (orderFields.side === 'buy' && isOnChainAsset(orderFields.quoteCurrency)) {
            res.statusCode = 400;
            return res.end(JSON.stringify({ error: `on-chain quote pairs are sell-side only — create a sell order of ${orderFields.quoteCurrency} for ${baseAsset} instead` }));
          }

          // For sell orders: lock the BASE asset in escrow now
          if (orderFields.side === 'sell') {
            // The escrow lock reads the per-wallet FILE, which on a node that has
            // never credited this address is a stub at 0 — a wallet funded elsewhere
            // (every mobile wallet) was rejected as "insufficient balance" while
            // /api/wallet/balance showed the coins. Reconcile the file to the ledger first.
            await this._reconcileWalletToLedger(ownerAddress, baseAsset);
            const lockResult = this.p2pEscrow.lock(this.walletManager, ownerAddress, orderFields.daiAmount, baseAsset);
            if (lockResult !== true) { res.statusCode = 400; return res.end(JSON.stringify(lockResult)); }
          }

          const result = this.p2pOrderStore.createOrder({ maker: ownerAddress, ...orderFields });
          if (result.error) {
            // Refund escrow if order creation failed after locking
            if (orderFields.side === 'sell') this.p2pEscrow.release(this.walletManager, ownerAddress, orderFields.daiAmount, baseAsset);
            res.statusCode = 400; return res.end(JSON.stringify(result));
          }

          result.order.escrowLocked = (orderFields.side === 'sell');
          this.p2pOrderStore._patchOrder(result.order.id, { escrowLocked: result.order.escrowLocked });
          const createPayload = {
            address, timestamp, action: 'create-order',
            side: orderFields.side,
            baseAsset: orderFields.baseAsset || 'DAI',
            quoteCurrency: orderFields.quoteCurrency,
            daiAmount: orderFields.daiAmount,
            pricePerDAI: orderFields.pricePerDAI,
            paymentMethods: orderFields.paymentMethods || [],
            minTrade: orderFields.minTrade ?? 0,
            maxTrade: orderFields.maxTrade ?? null,
            baseDecimals: orderFields.baseDecimals ?? null,
          };
          const createAuth = makeP2PAuth(body, createPayload);
          this._queueP2PTransition({ type: 'p2p-order-created', ...result.order }, { auth: createAuth });
          this.gossip.publish('p2p-order', { ...result.order, _auth: createAuth }).catch(() => {});
          return res.end(JSON.stringify(result));
        }).catch(e => { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); });
        return;
      }

      // POST /api/p2p/orders/:id/cancel
      const orderActionMatch = url.pathname.match(/^\/api\/p2p\/orders\/([^/]+)\/([^/]+)$/);
      if (req.method === 'POST' && orderActionMatch) {
        const [, orderId, action] = orderActionMatch;

        if (action === 'cancel') {
          readBody().then(body => {
            const { address, signingPublicKey, signature, timestamp } = body;
            const auth = verifyP2PAuth(address, signingPublicKey, signature,
              { address, timestamp, action: 'cancel-order', orderId });
            if (auth.error) { res.statusCode = 401; return res.end(JSON.stringify(auth)); }
            const ownerAddress = auth.address;

            const order = this.p2pOrderStore.getOrder(orderId);
            if (!order) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'order not found' })); }
            if (order.maker !== ownerAddress && order.maker !== address) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'not your order' })); }

            // Capture before cancelOrder mutates the object in-place via Object.assign
            const { side: orderSide, escrowLocked: wasEscrowLocked, daiAmount: orderDAIAmount } = order;
            const cancelBase = order.baseAsset || 'DAI';

            const result = this.p2pOrderStore.cancelOrder(orderId);
            if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }

            // Refund escrow for sell orders (in the order's base asset)
            if (orderSide === 'sell' && wasEscrowLocked) {
              this.p2pEscrow.release(this.walletManager, ownerAddress, orderDAIAmount, cancelBase);
            }
            // Refund escrow for buy orders where taker locked (handled in trade cancel)
            const cancelPayload = { address, timestamp, action: 'cancel-order', orderId };
            const cancelAuth = makeP2PAuth(body, cancelPayload);
            this._queueP2PTransition({ type: 'p2p-order-cancelled', orderId, maker: ownerAddress, side: orderSide, escrowLocked: wasEscrowLocked, daiAmount: orderDAIAmount, ...(cancelBase !== 'DAI' ? { baseAsset: cancelBase } : {}), updatedAt: Date.now() }, { auth: cancelAuth });
            this.gossip.publish('p2p-order', { ...result.order, _auth: cancelAuth }).catch(() => {});
            return res.end(JSON.stringify(result));
          }).catch(e => { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); });
          return;
        }

        // POST /api/p2p/orders/:id/select — taker selects order
        if (action === 'select') {
          readBody().then(async body => {
            const { address, signingPublicKey, signature, timestamp, daiAmount, quoteAmount, takerPayoutAddress } = body;
            /* takerPayoutAddress decides where the taker's funds land and was
               not signed before 0.4.35 — a tampered request could redirect the
               payout while the taker's signature still verified. */
            const auth = verifyP2PAuth(address, signingPublicKey, signature,
              { address, timestamp, action: 'select-order', orderId, daiAmount, quoteAmount,
                takerPayoutAddress: takerPayoutAddress || null });
            if (auth.error) { res.statusCode = 401; return res.end(JSON.stringify(auth)); }
            const ownerAddress = auth.address;

            const order = this.p2pOrderStore.getOrder(orderId);
            if (!order) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'order not found' })); }
            const baseAsset = order.baseAsset || 'DAI';

            // ── Atomic on-chain swap ────────────────────────────────────────────
            // Sell order whose quote is another on-chain asset (e.g. KGST/aiBDT):
            // maker's base already sits in escrow; the taker's quote debits here.
            // Both legs settle in ONE p2p-swap-filled transition — no payment-sent
            // step. The taker pays from their DAI wallet and receives the sold
            // asset in that same wallet. The seller receives the quote at the
            // dai… address on the order's payment method.
            if (order.side === 'sell' && isOnChainAsset(order.quoteCurrency)) {
              const quoteAsset = order.quoteCurrency;
              const priceCheck = this.p2pOrderStore.quoteMatchesPrice(order, daiAmount, quoteAmount);
              if (priceCheck.error) {
                res.statusCode = 400;
                return res.end(JSON.stringify(priceCheck));
              }
              // Both legs move through the wallet FILES below, so both sides of the
              // swap need the file caught up to the ledger first (see _reconcileWalletToLedger).
              await this._reconcileWalletToLedger(ownerAddress, quoteAsset);
              const takerQuoteBal = this._confirmedBalance(ownerAddress, quoteAsset);
              if (takerQuoteBal < quoteAmount) {
                res.statusCode = 402;
                return res.end(JSON.stringify({ error: `insufficient ${quoteAsset} balance: have ${assetFormatAmount(quoteAsset, takerQuoteBal)}, need ${assetFormatAmount(quoteAsset, quoteAmount)}`, currency: quoteAsset }));
              }

              const result = this.p2pOrderStore.selectOrder(orderId, { taker: ownerAddress, daiAmount, quoteAmount, takerPayoutAddress });
              if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
              const tradeId = result.trade.id;

              // Referral fee (0.3% of the base leg), same policy as manual release.
              const referrer = this.p2pReferral.referrerForTrade({ buyer: ownerAddress, seller: order.maker });
              const referralFee = referrer ? this.p2pReferral.creditFee(referrer, daiAmount, tradeId) : 0;

              // Buyer pays from ownerAddress and receives the base there.
              // Seller receives the quote at the listed payment-method address.
              const quoteRecipient = quotePayoutAddress(order) || order.maker;
              this.walletManager.debit(ownerAddress, quoteAmount, quoteAsset);
              this.walletManager.credit(quoteRecipient, quoteAmount, quoteAsset);
              this.p2pEscrow.release(this.walletManager, ownerAddress, daiAmount - referralFee, baseAsset);
              if (referralFee > 0) this.p2pEscrow.release(this.walletManager, referrer, referralFee, baseAsset);

              const done = this.p2pOrderStore.completeTrade(tradeId);
              const swapTransition = {
                type: 'p2p-swap-filled', tradeId, orderId,
                maker: order.maker, taker: ownerAddress,
                ...(baseAsset !== 'DAI' ? { baseAsset } : {}),
                baseAmount: daiAmount, quoteAsset, quoteAmount,
                pricePerDAI: order.pricePerDAI,
                baseRecipient: ownerAddress, quoteRecipient,
                referrer: referrer || null, referralFee,
                updatedAt: Date.now(),
              };
              const selectPayload = { address, timestamp, action: 'select-order', orderId, daiAmount, quoteAmount,
                takerPayoutAddress: takerPayoutAddress || null };
              this._queueP2PTransition(swapTransition, { auth: makeP2PAuth(body, selectPayload) });
              this.gossip.publish('p2p-order', this.p2pOrderStore.getOrder(orderId)).catch(() => {});
              this.gossip.publish('p2p-trade', done.trade || result.trade).catch(() => {});
              return res.end(JSON.stringify({ ...done, atomic: true, referralFee }));
            }

            // ── Manual flow (off-chain quote) ───────────────────────────────────
            // For buy orders: taker is selling the base, so lock taker's base in escrow
            if (order.side === 'buy') {
              await this._reconcileWalletToLedger(ownerAddress, baseAsset);
              const lockResult = this.p2pEscrow.lock(this.walletManager, ownerAddress, daiAmount, baseAsset);
              if (lockResult !== true) { res.statusCode = 400; return res.end(JSON.stringify(lockResult)); }
            }

            const result = this.p2pOrderStore.selectOrder(orderId, { taker: ownerAddress, daiAmount, quoteAmount, takerPayoutAddress });
            if (result.error) {
              if (order.side === 'buy') this.p2pEscrow.release(this.walletManager, ownerAddress, daiAmount, baseAsset);
              res.statusCode = 400; return res.end(JSON.stringify(result));
            }

            const selectPayload = { address, timestamp, action: 'select-order', orderId, daiAmount, quoteAmount,
              takerPayoutAddress: takerPayoutAddress || null };
            this._queueP2PTransition({ type: 'p2p-trade-created', ...result.trade, orderSide: order.side, ...(baseAsset !== 'DAI' ? { baseAsset } : {}) }, { auth: makeP2PAuth(body, selectPayload) });
            this.gossip.publish('p2p-order', this.p2pOrderStore.getOrder(orderId)).catch(() => {});
            this.gossip.publish('p2p-trade', result.trade).catch(() => {});
            return res.end(JSON.stringify(result));
          }).catch(e => { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); });
          return;
        }
      }

      // GET /api/p2p/trades/my?address=xxx
      if (req.method === 'GET' && url.pathname === '/api/p2p/trades/my') {
        const address = url.searchParams.get('address');
        if (!address) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'address required' })); }
        const trades = this.p2pOrderStore.listMyTrades(address).map(t => ({
          ...t,
          order: this.p2pOrderStore.getOrder(t.orderId),
        }));
        return res.end(JSON.stringify({ trades }));
      }

      // GET /api/p2p/trades/:id
      const tradeDetailMatch = url.pathname.match(/^\/api\/p2p\/trades\/([^/]+)$/);
      if (req.method === 'GET' && tradeDetailMatch) {
        const trade = this.p2pOrderStore.getTrade(tradeDetailMatch[1]);
        if (!trade) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'not found' })); }
        const order = this.p2pOrderStore.getOrder(trade.orderId);
        return res.end(JSON.stringify({ trade, order }));
      }

      // POST /api/p2p/trades/:id/:action
      const tradeActionMatch = url.pathname.match(/^\/api\/p2p\/trades\/([^/]+)\/([^/]+)$/);
      if (req.method === 'POST' && tradeActionMatch) {
        const [, tradeId, action] = tradeActionMatch;

        readBody().then(body => {
          const { address, signingPublicKey, signature, timestamp, reason } = body;
          // `reason` is free text that gets persisted into brain transitions and
          // gossiped network-wide, so it must be attributable. Prefer a signature
          // that commits to it; fall back to the legacy payload (which does not)
          // so older clients keep working, but then DROP the reason rather than
          // recording unsigned text as something the user said.
          let authPayload = { address, timestamp, action, tradeId, ...(reason !== undefined ? { reason } : {}) };
          let auth = verifyP2PAuth(address, signingPublicKey, signature, authPayload);
          let reasonSigned = !auth.error;
          if (auth.error && reason !== undefined) {
            authPayload = { address, timestamp, action, tradeId };
            auth = verifyP2PAuth(address, signingPublicKey, signature, authPayload);
            reasonSigned = false;
          }
          if (auth.error) { res.statusCode = 401; return res.end(JSON.stringify(auth)); }
          const signedReason = reasonSigned ? reason : undefined;
          const ownerAddress = auth.address;

          const trade = this.p2pOrderStore.getTrade(tradeId);
          if (!trade) { res.statusCode = 404; return res.end(JSON.stringify({ error: 'trade not found' })); }
          const order = this.p2pOrderStore.getOrder(trade.orderId);

          const _isAddr = (a) => a === ownerAddress || a === address;

          if (action === 'payment-sent') {
            // Only the taker (for sell orders) or maker (for buy orders) marks payment sent
            const payer = order?.side === 'sell' ? trade.taker : order?.maker;
            if (!_isAddr(payer)) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'not the payer' })); }
            const result = this.p2pOrderStore.markPaymentSent(tradeId);
            if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
            this._queueP2PTransition({ type: 'p2p-trade-payment-sent', tradeId, updatedAt: Date.now() }, { auth: makeP2PAuth(body, authPayload) });
            this.gossip.publish('p2p-trade', result.trade).catch(() => {});
            return res.end(JSON.stringify(result));
          }

          if (action === 'release') {
            // Seller releases escrow → DAI goes to buyer
            // Sell order: maker is seller, taker is buyer. Maker releases to taker.
            // Buy order: taker is seller, maker is buyer. Taker releases to maker.
            const releaser = order?.side === 'sell' ? order?.maker : trade.taker;
            const recipient = order?.side === 'sell' ? trade.taker : order?.maker;
            if (!_isAddr(releaser)) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'not authorized to release' })); }

            // Referral fee: deduct from escrow before releasing to buyer.
            // Prefer the DAI buyer's referrer; fall back to the seller's so a
            // code entered on create-order still pays.
            const referrer = this.p2pReferral.referrerForTrade({ buyer: recipient, seller: releaser });
            const referralFee = referrer ? this.p2pReferral.creditFee(referrer, trade.daiAmount, tradeId) : 0;
            const releaseAmount = trade.daiAmount - referralFee;

            const relBase = order?.baseAsset || 'DAI';
            const releaseResult = this.p2pEscrow.release(this.walletManager, recipient, releaseAmount, relBase);
            if (releaseResult !== true) { res.statusCode = 400; return res.end(JSON.stringify(releaseResult)); }
            if (referralFee > 0) {
              this.p2pEscrow.release(this.walletManager, referrer, referralFee, relBase);
            }

            const result = this.p2pOrderStore.completeTrade(tradeId);
            if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
            this._queueP2PTransition({ type: 'p2p-trade-release', tradeId, recipient, daiAmount: releaseAmount, referrer: referrer || null, referralFee, ...(relBase !== 'DAI' ? { baseAsset: relBase } : {}), updatedAt: Date.now() }, { auth: makeP2PAuth(body, authPayload) });
            this.gossip.publish('p2p-trade', result.trade).catch(() => {});
            this.gossip.publish('p2p-order', this.p2pOrderStore.getOrder(trade.orderId)).catch(() => {});
            return res.end(JSON.stringify({ ...result, referralFee }));
          }

          if (action === 'cancel') {
            const canCancel = _isAddr(trade.taker) || (order && _isAddr(order.maker));
            if (!canCancel) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'not a trade participant' })); }

            // Refund escrow only for BUY takes: the taker locked this trade's
            // amount at select. Sell listings locked the full remaining size at
            // create — cancelling the take must leave that escrow on the order.
            const locker = order?.side === 'sell' ? order?.maker : trade.taker;
            const lockAmt = trade.daiAmount;
            const cnclBase = order?.baseAsset || 'DAI';
            const refundEscrow = order?.side === 'buy';
            if (refundEscrow) {
              this.p2pEscrow.release(this.walletManager, locker, lockAmt, cnclBase);
            }
            const result = this.p2pOrderStore.cancelTrade(tradeId);
            if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
            this._queueP2PTransition({ type: 'p2p-trade-cancel', tradeId, locker, daiAmount: refundEscrow ? lockAmt : 0, escrowLocked: refundEscrow, ...(cnclBase !== 'DAI' ? { baseAsset: cnclBase } : {}), updatedAt: Date.now() }, { auth: makeP2PAuth(body, authPayload) });
            this.gossip.publish('p2p-trade', result.trade).catch(() => {});
            this.gossip.publish('p2p-order', this.p2pOrderStore.getOrder(trade.orderId)).catch(() => {});
            return res.end(JSON.stringify(result));
          }

          if (action === 'dispute') {
            const canDispute = _isAddr(trade.taker) || (order && _isAddr(order.maker));
            if (!canDispute) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'not a trade participant' })); }
            const result = this.p2pOrderStore.disputeTrade(tradeId, { reason: signedReason });
            if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
            this._queueP2PTransition({ type: 'p2p-trade-dispute', tradeId, reason: signedReason || '', updatedAt: Date.now() }, { auth: makeP2PAuth(body, authPayload) });
            this.gossip.publish('p2p-trade', result.trade).catch(() => {});
            return res.end(JSON.stringify(result));
          }

          res.statusCode = 400;
          res.end(JSON.stringify({ error: `unknown action: ${action}` }));
        }).catch(e => { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); });
        return;
      }

      // ── Referral API ──────────────────────────────────────────────────────────────

      // GET /api/p2p/referral?address=xxx — get referral code + stats
      if (req.method === 'GET' && url.pathname === '/api/p2p/referral') {
        const address = url.searchParams.get('address');
        if (!address) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'address required' })); }
        return res.end(JSON.stringify(this.p2pReferral.getStats(address)));
      }

      // POST /api/p2p/referral/apply — bind a referrer to an address
      if (req.method === 'POST' && url.pathname === '/api/p2p/referral/apply') {
        readBody().then(body => {
          const { address, signingPublicKey, signature, timestamp, code } = body;
          if (!address || !code) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'address and code required' })); }
          // Signature-gated so a remote caller can't apply referral codes on behalf of
          // arbitrary addresses (the credited referrer/referee are payout-bearing).
          const auth = verifyP2PAuth(address, signingPublicKey, signature,
            { address, timestamp, action: 'apply-referral', code });
          if (auth.error) { res.statusCode = 401; return res.end(JSON.stringify(auth)); }
          const result = this.p2pReferral.applyReferral(auth.address, code);
          if (result.error) { res.statusCode = 400; return res.end(JSON.stringify(result)); }
          this.gossip.publish('p2p-referral', {
            address: auth.address, referrer: result.referrer, code: String(code).toUpperCase(),
            _auth: makeP2PAuth(body, { address, timestamp, action: 'apply-referral', code }),
          }).catch(() => {});
          return res.end(JSON.stringify(result));
        }).catch(e => { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); });
        return;
      }

      // POST /api/p2p/local-auth — sign a P2P auth payload using the local node wallet
      // Renderer calls this to get a signed auth token without needing the private key.
      // Localhost-only: this signs an arbitrary caller-supplied payload with the node's
      // on-disk identity key, so a remote caller (e.g. via the nginx /api/ proxy) could
      // mint P2P/OTC auth tokens as this node's wallet and move its escrowed DAI.
      if (req.method === 'POST' && url.pathname === '/api/p2p/local-auth') {
        if (!isTrulyLocalRequest(req)) {
          res.statusCode = 403;
          return res.end(JSON.stringify({ error: 'This endpoint is restricted to localhost.' }));
        }
        readBody().then(body => {
          let wallet = this.identityWallet;
          if (wallet) wallet = this.walletManager.ensureCanonicalAddress(wallet);
          if (!wallet?.signingPublicKey || !wallet?.sign) {
            res.statusCode = 503;
            return res.end(JSON.stringify({ error: 'signing key not available' }));
          }
          const { action, ...extraFields } = body;
          if (!action) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'action required' })); }
          const timestamp = Date.now();
          const address = Wallet.deriveAddressFromSigningKey(wallet.signingPublicKey) || wallet.address;
          if (address !== (this.config.wallet || this.config.daiWallet)) {
            this.config.daiWallet = address;
            this.config.wallet = address;
            this.identityWallet = wallet;
            this._persistWalletToConfig?.(address);
          }
          const payloadObj = { address, timestamp, action, ...extraFields };
          const signature = wallet.sign(JSON.stringify(payloadObj));
          return res.end(JSON.stringify({
            address,
            signingPublicKey: wallet.signingPublicKey,
            signature,
            timestamp,
          }));
        }).catch(e => { res.statusCode = 400; res.end(JSON.stringify({ error: e.message })); });
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });

    // Handle listen errors gracefully (prevents hard crash on EADDRINUSE etc.)
    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        console.error(`[DAI-Miner] ❌ Wallet API port ${port} is already in use.`);
        console.error('   Another DAI Miner instance (Electron or CLI) is probably still running.');
        console.error('   Kill it or change walletApiPort in your config to use a different port.');
      } else {
        console.error('[DAI-Miner] Wallet API server error:', err.message);
      }
      this.walletApiServer = null;
    });

    // Remote peer access is on by default (P2P gossip, job relay, discovery).
    // Set localOnly: true in config to bind 127.0.0.1 and skip firewall rules.
    const localOnly = this.config.localOnly === true;
    const bindHost = localOnly ? '127.0.0.1' : (this.config.bindHost || '0.0.0.0');
    server.listen(port, bindHost, () => {
      if (!localOnly) this._openFirewallPort(port);
      this._startP2PPriceSampler();
      console.log(`[DAI-Miner] Wallet API listening on http://${bindHost}:${port}${localOnly ? ' (localOnly)' : ''}`);
      console.log(`   Wallet: curl "http://localhost:${port}/api/wallet/balance?address=${this.config.wallet}"`);
      console.log(`   Submit job: curl -X POST http://localhost:${port}/job -d '{"payload":{"address":"bc1q..."}}'`);
      console.log(`   Check status: curl http://localhost:${port}/job/<jobId>/status`);
      console.log(`   Verdict+profile: curl http://localhost:${port}/job/<jobId>/result`);
      console.log(`   Node info: curl http://localhost:${port}/status`);
      console.log(`   LLM chat: POST http://localhost:${port}/api/chat`);
      console.log(`   LLM generate: POST http://localhost:${port}/api/generate`);
      console.log(`   Models: GET http://localhost:${port}/api/models`);
      console.log(`   Brain state: GET http://localhost:${port}/api/brain/state`);
      console.log(`   Brain weights: GET http://localhost:${port}/api/brain/weights`);
      console.log(`   Brain feedback: POST http://localhost:${port}/api/brain/feedback`);
      console.log(`   Brain vote: POST http://localhost:${port}/api/brain/vote`);
      console.log(`   Brain sync (peer push): POST http://localhost:${port}/api/brain/sync/event`);
      console.log(`   Cached profile: GET http://localhost:${port}/profile/<address>`);
      console.log(`   (legacy still works: /test/job )`);
    });

    this.walletApiServer = server;
  }

  /**
   * Genesis-pin guard for IPFS chain snapshots. A snapshot is only adoptable when
   * its height-0 block hashes to the pinned network genesis. Without this, a stale
   * pre-fork snapshot still cached locally (or advertised by a lagging bootnode)
   * would overwrite our fresh genesis every startup — the node then has to heal via
   * bootnode sync. Returns true when there is no pin (dev builds).
   */
  _ipfsSnapshotGenesisOk(blocks) {
    if (!EXPECTED_GENESIS_HASH) return true;
    const g = blocks[0]?.getHashSync();
    if (g === EXPECTED_GENESIS_HASH) return true;
    console.warn(`[DAI-Miner] Ignoring IPFS chain snapshot — genesis ${g?.slice(0, 12) ?? 'none'}… ≠ pinned ${EXPECTED_GENESIS_HASH.slice(0, 12)}…`);
    return false;
  }

  async syncChain() {
    console.log('[DAI-Miner] Syncing chain...');

    // 1. Load persisted chain from disk
    const persisted = this.chainStore.loadChain();
    if (persisted.length > 0) {
      this.chain = persisted.map(b => DAIBlock.fromJSON ? DAIBlock.fromJSON(b) : new DAIBlock(b));
      // Rebuild minedRequestIds from the persisted chain so we never re-compute
      // a job that was already included in a block before a restart.
      for (const block of this.chain) {
        for (const r of (block.jobResults || [])) {
          if (r.requestId) this.minedRequestIds.add(r.requestId);
        }
      }
      console.log(`[DAI-Miner] Loaded ${this.chain.length} blocks from disk (${this.minedRequestIds.size} known request IDs)`);
      // Ledger replay is deferred — eager replay of 50k blocks OOMs the Electron shell.
    }

    // 1b. Auto-migrate off a stale pre-fork chain: if our on-disk genesis no
    // longer matches the pinned network genesis, wipe the old chain (keeping
    // wallets) so the new genesis is built below. This is what lets an upgraded
    // client join the post-fork chain without a manual wipe.
    this._migrateChainIfStale();

    // 2. If still empty, create genesis. With a snapshot (config.genesisSnapshot
    // or the bundled one) this is a migration genesis that mints the carried-over
    // balances/nonces as canonical ledger state (see scripts/genesis/README.md).
    // The genesis block itself is then synced to peers, so miners converge on one identity.
    if (this.chain.length === 0) {
      // Genesis difficulty MUST be a fixed constant identical on miner + bootnode (3 = MIN_DIFFICULTY).
      // It is read by getNextDifficulty for block #1's expected difficulty; using the mutable
      // this.currentDifficulty made the miner (3) and bootnode (4) disagree → block #1 rejected.
      // Bundled snapshot mints balances, nonces, and stables. An operator file
      // is used only when it hashes to the same genesis.
      const g = createGenesisBlock({
        snapshot: networkGenesisSnapshot(this.config.genesisSnapshot),
        difficulty: 3,
      });
      this.chain.push(g.genesis);
      this.chainStore.saveChain(this.chain);
      if (g.migration) {
        console.log(`[DAI-Miner] Migration genesis: ${g.count} allocations, ${(g.total / 1e9).toFixed(4)} DAI minted ` +
          `(hash ${g.genesis.getHashSync().slice(0, 12)}…). Balances derive from the chain on rebuild.`);
      } else {
        // Legacy config.genesisAlloc (applied outside the ledger — NOTE: this is
        // wiped by _rebuildBalancesFromChain; prefer config.genesisSnapshot).
        const alloc = this.config.genesisAlloc;
        if (alloc && typeof alloc === 'object') {
          for (const [address, amount] of Object.entries(alloc)) {
            const raw = Number(amount);
            if (raw > 0) {
              this.walletManager.credit(address, raw);
              console.log(`[DAI-Miner] Genesis alloc: ${address} +${raw} (${(raw / 1e9).toFixed(4)} DAI)`);
            }
          }
        }
      }
    }

    // 2b. Prefetch IPFS CIDs (bootnode or local cache) before catch-up so sync
    // survives when every configured bootnode is unreachable.
    if (this.ipfsSync && this.config.bootnodes?.length > 0) {
      await this.ipfsSync.fetchLatestCIDs();
      if (!this._pendingIPFSChainSnap) {
        const chainSnap = await this.ipfsSync.fetchChainSnapshot();
        if (chainSnap?.blocks?.length) {
          this._pendingIPFSChainSnap = chainSnap;
        }
      }
    }

    // 3. Apply IPFS chain snapshot if it extends our local chain
    if (this._pendingIPFSChainSnap) {
      const snap = this._pendingIPFSChainSnap;
      delete this._pendingIPFSChainSnap;
      const localHeight = this.chain.length ? this.chain[this.chain.length - 1].height : -1;
      if (snap.height > localHeight) {
        try {
          const blocks = snap.blocks.map(b => DAIBlock.fromJSON(b));
          const chainCheck = this._ipfsSnapshotGenesisOk(blocks)
            ? validateBlockChain(blocks, [])
            : { valid: false };
          if (chainCheck.valid) {
            this.chain = chainCheck.chain;
            this.chainStore.saveChain(this.chain);
            // Rebuild minedRequestIds from IPFS snapshot
            for (const b of this.chain) {
              for (const r of (b.jobResults || [])) {
                if (r.requestId) this.minedRequestIds.add(r.requestId);
              }
            }
            console.log(`[DAI-Miner] Applied IPFS chain snapshot: ${this.chain.length} blocks (height ${snap.height})`);
          }
        } catch (e) {
          console.warn('[DAI-Miner] Failed to apply IPFS chain snapshot:', e.message);
        }
      }
    }

    // 4. Sync from bootnodes (production-ready path)
    this._balancesRebuiltThisSync = false;
    if (this.config.bootnodes && this.config.bootnodes.length > 0) {
      await this.syncFromBootnodes();
    }
    // Reconcile wallets when the chain grew or was replaced (e.g. after scp/fork recovery).
    // Skip when already rebuilt for this tip — replaying 50k blocks inside Electron OOMs.
    // The transaction index is rebuilt unconditionally: unlike the ledger replay
    // below it verifies nothing and runs no crypto, so it is a cheap linear walk
    // even over a long chain. Tying it to _needsBalanceRebuild() left it empty on
    // every normal restart, since that check correctly skips the expensive replay
    // when balances on disk are already current.
    if (this.chain.length > 0) this.txIndex.rebuild(this.chain);

    if (this.chain.length > 0 && !this._balancesRebuiltThisSync && this._needsBalanceRebuild()) {
      await this._rebuildBalancesFromChain();
      this._balancesRebuiltThisSync = true;
    } else if (this.chain.length > 0 && !this.txLedger) {
      await this._refreshTxLedger();
    }

    // 5. Layer 4: cold-start brain sync — find latest state-snapshot in chain and apply
    await this._applyColdStartBrainSnapshot();

    this._replayReputation();
    console.log(`[DAI-Miner] Synced to height ${this.chain.length - 1}`);
  }

  async _applyColdStartBrainSnapshot() {
    // Walk chain backwards to find the most recent state-snapshot stateTransition
    let snapshotCID = null;
    let snapshotHeight = -1;
    for (let i = this.chain.length - 1; i >= 0; i--) {
      const block = this.chain[i];
      const snap = (block.stateTransitions || []).find(t => t.type === 'state-snapshot' && t.brainCID);
      if (snap) { snapshotCID = snap.brainCID; snapshotHeight = block.height; break; }
    }
    if (!snapshotCID) return;

    const brainDir = getBrainDataDir();
    if (!brainDir) return;

    try {
      const snap = await this.ipfsSync.store.getJSON(snapshotCID);
      if (!snap?.weights) return;
      // Write weights (and pools if present) from snapshot
      fs.writeFileSync(path.join(brainDir, 'weights.json'), JSON.stringify(snap.weights, null, 2));
      if (snap.pools) fs.writeFileSync(path.join(brainDir, 'pools.json'), JSON.stringify(snap.pools, null, 2));
      console.log(`[DAI-Miner] Cold-start: applied brain snapshot from height ${snapshotHeight} (CID ${snapshotCID.slice(0, 16)}…)`);

      // Replay any stateTransitions from snapshotHeight+1 to tip
      const brain = await getBrain().catch(() => null);
      if (brain && this.brainSync) {
        for (let i = snapshotHeight + 1; i < this.chain.length; i++) {
          for (const t of (this.chain[i].stateTransitions || [])) {
            if (t.type === 'brain-feedback' || t.type === 'brain-weight') {
              await this.processStateTransition(t).catch(() => {});
            }
          }
        }
      }
    } catch (e) {
      console.warn('[DAI-Miner] Cold-start brain sync failed:', e.message);
    }
  }

  async syncFromBootnodes() {
    // Build a candidate list: registered peers first, then bootnodes
    const candidates = [];

    // 1. Query bootnode(s) for known peers — they expose host:walletApiPort
    for (const bootnode of (this.config.bootnodes || [])) {
      try {
        const base = bootnode.endsWith('/') ? bootnode : bootnode + '/';
        const r = await fetch(`${base}peers`, { signal: AbortSignal.timeout(6000) });
        if (!r.ok) continue;
        const { peers } = await r.json();
        for (const p of (peers || [])) {
          if (p.host && p.walletApiPort && p.host !== 'localhost' && p.host !== '127.0.0.1') {
            candidates.push({ label: p.wallet?.slice(0, 8) ?? p.host, base: `http://${p.host}:${p.walletApiPort}` });
          }
        }
      } catch { /* bootnode unreachable */ }
    }

    // 2. Also try bootnodes directly (they accumulate blocks via /submit-block)
    for (const bootnode of (this.config.bootnodes || [])) {
      const base = bootnode.endsWith('/') ? bootnode : bootnode + '/';
      candidates.push({ label: bootnode, base: bootnode.replace(/\/$/, '') });
    }

    // 2b. Peer directory pinned to IPFS — works even when every configured bootnode is
    // unreachable, as long as we (or a prior run) ever learned the directory's CID.
    // This is what makes sync genuinely independent of the two default bootnodes:
    // the directory is built from every miner that has ever registered, and
    // fetchLatestCIDs() falls back to a local on-disk CID cache when bootnodes are down.
    if (this.ipfsSync) {
      try {
        await this.ipfsSync.fetchLatestCIDs();
        const walletAddr = this.config.daiWallet || this.config.wallet;
        const ipfsPeers  = await this.ipfsSync.fetchPeerDirectory(walletAddr);
        const known = new Set(candidates.map(c => c.base));
        for (const p of ipfsPeers) {
          // Directories pinned by older bootnodes carry followers too, with a
          // NAT'd host or the literal 'localhost'. Never dial those.
          if (p.reachable === false) continue;
          if (!p.host || p.host === 'localhost' || p.host === '127.0.0.1') continue;
          const base = `http://${p.host}:${p.walletApiPort}`;
          if (!known.has(base)) {
            known.add(base);
            candidates.push({ label: p.wallet?.slice(0, 8) ?? p.host, base });
          }
        }
      } catch { /* IPFS unreachable too — proceed with whatever we have */ }
    }

    // 2c. Directly-connected swarm peers. These need no reachable address and no
    // bootnode, so they are the only candidates that still work when every
    // bootnode is down and this node is behind NAT.
    for (const c of (this.swarm?.syncCandidates() || [])) candidates.push(c);

    // Uniform read interface so the sync logic below is transport-agnostic:
    // HTTP candidates fetch a URL, swarm candidates round-trip over the DHT.
    for (const c of candidates) {
      if (c.get) continue;
      c.get = (path, timeoutMs = 15000) =>
        fetch(`${c.base}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
          .then(r => (r.ok ? r.json() : null))
          .catch(() => null);
    }

    if (!candidates.length) {
      console.log('[DAI-Miner] No sync candidates found');
      return;
    }
    console.log(`[DAI-Miner] [Sync] ${candidates.length} candidates — querying tips…`);

    // 3. Find the candidate with the most chainWork (heaviest chain) across the whole network
    let bestHeight = -1;
    let bestPeer   = null;
    let bestLabel  = null;
    let bestWork   = '0';
    let bestHash   = '';

    await Promise.allSettled(candidates.map(async c => {
      const name = c.label ?? c.base;
      try {
        const tip = await c.get('/chain/tip', 15000);
        if (!tip) { console.log(`[DAI-Miner] [Sync] ${name} tip → no response`); return; }
        const work = tip.chainWork || '0';
        const hash = tip.hash || '';
        console.log(`[DAI-Miner] [Sync] ${name} height=${tip.height} work=${work} hash=${String(hash).slice(0, 12)}`);
        if (compareChains({ chainWork: work, hash }, { chainWork: bestWork, hash: bestHash }) > 0) {
          bestHeight = tip.height ?? -1;
          bestPeer   = c;
          bestLabel  = name;
          bestWork   = work;
          bestHash   = hash;
        }
      } catch (e) { console.log(`[DAI-Miner] [Sync] ${name} tip fail: ${e.message}`); }
    }));
    const localWork = getTipChainWork(this.chain);
    const localTip  = this.chain[this.chain.length - 1];
    const peerTip   = { chainWork: bestWork, hash: bestHash };
    console.log(`[DAI-Miner] [Sync] best=${bestLabel} height=${bestHeight} work=${bestWork} | local work=${localWork}`);

    // 3b. Fork detection: compare our block at min(local, peer) height against the peer's.
    // Covers two cases:
    //   - local LONGER than peer: compare peer's tip against our block at same height
    //   - local SHORTER than peer: compare our current tip against peer's block at same height
    // A hash mismatch in either case means we're on a stale fork and must reset.
    let isFork = false;
    let forkCheckHeight = -1;
    // Use actual block height, not array index — chain may be truncated to last N blocks on disk
    const chainOffset    = this.chain[0]?.height ?? 0;
    const localChainHeight = this.chain.length > 0 ? this.chain[this.chain.length - 1].height : -1;
    if (bestPeer && bestHeight >= 1 && localChainHeight >= 1) {
      forkCheckHeight = Math.min(localChainHeight, bestHeight);
      try {
        const forkTo = bestHeight > forkCheckHeight ? forkCheckHeight + 1 : forkCheckHeight;
        const blocks = await bestPeer.get(`/chain/blocks?from=${forkCheckHeight}&to=${forkTo}`, 30000);
        if (Array.isArray(blocks)) {
          const peerRaw = selectPeerBlockOnTip(blocks, forkCheckHeight, DAIBlock);
          if (peerRaw) {
            const peerBlock  = DAIBlock.fromJSON ? DAIBlock.fromJSON(peerRaw) : new DAIBlock(peerRaw);
            const peerHash   = peerBlock.blockHash || peerBlock.getHashSync();
            const localBlock = this.chain.find(b => b.height === forkCheckHeight)
              ?? this.chain[forkCheckHeight - chainOffset];
            const localHash  = localBlock?.blockHash || localBlock?.getHashSync();
            if (localHash && peerHash !== localHash) {
              isFork = true;
              console.warn(`[DAI-Miner] Fork detected at block ${forkCheckHeight} (local: ${localHash.slice(0, 8)}… vs peer: ${peerHash.slice(0, 8)}…) — will bounded-reorg, not wipe`);
            }
          }
        }
      } catch { /* ignore — proceed without fork flag */ }
    }

    // 3c. Genesis check: if the peer's block 0 hash differs from ours, it's a completely
    // different network — never sync from it, regardless of chainWork.
    if (bestPeer && this.chain.length > 0) {
      const localGenesis     = this.chain.find(b => b.height === 0) ?? this.chain[0];
      const localGenesisHash = localGenesis?.getHashSync();
      if (localGenesisHash) {
        let genesisVerified = false;
        for (let attempt = 1; attempt <= 3 && !genesisVerified; attempt++) {
          try {
            const blocks = await bestPeer.get('/chain/blocks?from=0&to=0', 30000);
            if (Array.isArray(blocks) && blocks.length > 0) {
              const peerGenesis     = DAIBlock.fromJSON ? DAIBlock.fromJSON(blocks[0]) : new DAIBlock(blocks[0]);
              const peerGenesisHash = peerGenesis.getHashSync();
              if (peerGenesisHash !== localGenesisHash) {
                console.error(`[DAI-Miner] ⛔ GENESIS MISMATCH — peer ${bestLabel} is on a different network!`);
                console.error(`[DAI-Miner]    local genesis: ${localGenesisHash}`);
                console.error(`[DAI-Miner]    peer  genesis: ${peerGenesisHash}`);
                console.error(`[DAI-Miner]    Refusing to sync. Wipe ~/.dai-miner/chain if you intend to join a new network.`);
                return;
              }
              console.log(`[DAI-Miner] [Sync] Genesis hash verified ✓ (${localGenesisHash.slice(0, 12)}…)`);
              genesisVerified = true;
            }
          } catch (e) {
            if (attempt === 3) {
              console.warn(`[DAI-Miner] [Sync] Could not verify genesis hash against ${bestLabel}: ${e.message}`);
            }
          }
        }
      }
    }

    // 4. IPFS fallback if no live peer has a longer chain
    if (!bestPeer && this.ipfsSync) {
      const snap = await this.ipfsSync.fetchChainSnapshot();
      if (snap?.blocks?.length && snap.height > localChainHeight) {
        console.log(`[DAI-Miner] Applying IPFS chain snapshot (height ${snap.height})`);
        try {
          const blocks = snap.blocks.map(b => DAIBlock.fromJSON ? DAIBlock.fromJSON(b) : new DAIBlock(b));
          const chainCheck = this._ipfsSnapshotGenesisOk(blocks)
            ? validateBlockChain(blocks, [])
            : { valid: false };
          if (chainCheck.valid) {
            this.chain = chainCheck.chain;
            this.chainStore.saveChain(this.chain);
            for (const b of this.chain) {
              for (const r of (b.jobResults || [])) {
                if (r.requestId) this.minedRequestIds.add(r.requestId);
              }
            }
            console.log(`[DAI-Miner] IPFS sync: now at height ${snap.height}`);
          }
        } catch (e) { console.warn('[DAI-Miner] IPFS chain apply failed:', e.message); }
      }
      return;
    }

    if (!bestPeer) { console.log('[DAI-Miner] [Sync] no reachable peer found — aborting'); return; }

    // 5. Download blocks in chunks of 500
    // On a fresh start (only genesis locally) download from 0 and replace the whole
    // chain — this handles any genesis-hash divergence from previous runs cleanly.
    const CHUNK = 500;
    // Heaviest-chain rule: only sync if the best peer has strictly more chainWork.
    // Height alone is misleading — a fork with lower difficulty can have more blocks but less work.
    if (compareChains(peerTip, localTip) <= 0 && !isFork) {
      console.log(`[DAI-Miner] [Sync] local chain has equal or more chainWork — keeping`);
      return;
    }

    // Fork against a heavier (or equal-work lower-hash) peer: heal it with a
    // bounded reorg to the true common ancestor (within finality depth) BEFORE
    // the partial-reorg / full-resync path below, which escalates a few-block
    // miner fork into a genesis wipe that finality then rejects — leaving the
    // node permanently stuck on its own fork.
    if (isFork && bestPeer && compareChains(peerTip, localTip) > 0) {
      const healed = await this._tryBoundedReorg(bestPeer, bestHeight);
      if (healed) {
        console.log('[DAI-Miner] [Sync] Fork healed via bounded reorg — chains converged.');
        return;
      }
    }

    // Determine sync mode:
    //   - incremental: peer is simply ahead (or we only have genesis), append new blocks
    //   - partial reorg: competing tip (fork at local tip only), keep common prefix and download tail
    //   - full fresh start: deep fork only (genesis-only local chain is handled incrementally now)
    let isFreshStart = isFork; // no longer treat genesis-only as fresh-start
    let localHeight = -1;
    if (!isFreshStart) {
      localHeight = localChainHeight;  // incremental from actual tip height (or 0 if genesis-only)
    } else if (isFork && (bestHeight - localChainHeight) <= 50 && localChainHeight > 0) {
      // Short fork (peer at most 50 blocks ahead): try partial reorg from the fork point.
      // If the anchor check fails (fork is deeper than expected), the mismatch handler
      // re-downloads the full chain from genesis as a fallback.
      localHeight = forkCheckHeight - 1;
    }
    // else: full fresh start (localHeight stays -1, downloads from genesis)
    // Save before the download loop mutates localHeight — used for anchor lookup after download.
    let anchorHeight = localHeight;

    // Nothing to do: peer not taller and not a fork
    if (bestHeight <= localChainHeight && !isFork && compareChains(peerTip, localTip) <= 0) return;

    const syncModeLabel = !isFreshStart ? '' : localHeight >= 0 ? ` [fork reorg from ${localHeight + 1}]` : ' [fresh start — replacing chain from 0]';
    console.log(`[DAI-Miner] Syncing from ${bestLabel} (peer height ${bestHeight}, local ${localChainHeight})${syncModeLabel}`);

    const downloadedBlocks = [];
    const MAX_CHUNK_RETRIES = 3;
    let chunkRetries = 0;
    while (localHeight < bestHeight) {
      const from = localHeight + 1;
      const to   = Math.min(from + CHUNK - 1, bestHeight);
      try {
        const blocks = await bestPeer.get(`/chain/blocks?from=${from}&to=${to}`, 60000);
        if (!Array.isArray(blocks) || blocks.length === 0) break;
        if (isFreshStart) {
          downloadedBlocks.push(...blocks);
        } else {
          let added = 0;
          for (const bd of blocks) {
            const block = DAIBlock.fromJSON ? DAIBlock.fromJSON(bd) : new DAIBlock(bd);
            const prev  = this.chain[this.chain.length - 1];
            // Use block.height (not array index) so truncated chains work correctly.
            // Prefer stored blockHash over re-computation: getHashSync() changes when block.js fields change.
            const prevHash = prev.blockHash || prev.getHashSync();
            if (block.previousHash === prevHash && block.height === prev.height + 1) {
              const check = validateBlockExtended(block, {
                parent: prev, chainPrefix: this.chain, ledger: this.txLedger, strictTx: false,
              });
              if (!check.valid) {
                console.warn(`[DAI-Miner] Sync rejected block #${block.height} (${check.reason})`);
                break;
              }
              this._applyBlockState(block);
              this.chain.push(block);
              this.txIndex.addBlock(block);
              this.chainStore.saveBlock(block);
              this._advanceTxLedger(block);
              this.currentDifficulty = getNextDifficulty(this.chain);
              added++;
              // Yield to the event loop periodically so applying a large catch-up
              // batch (validate + apply + save + hash per block) doesn't block the
              // HTTP API for seconds. Safe: handleIncomingBlock defers while syncing.
              if (added % 25 === 0) await new Promise(r => setImmediate(r));
            }
          }
          if (!added) {
            const first = DAIBlock.fromJSON ? DAIBlock.fromJSON(blocks[0]) : new DAIBlock(blocks[0]);
            const prev  = this.chain[this.chain.length - 1];
            const prevHash = prev?.blockHash || prev?.getHashSync();
            if (prevHash && first.previousHash !== prevHash) {
              console.warn(
                `[DAI-Miner] Fork at tip: block #${first.height} parent ${first.previousHash.slice(0, 8)}… ` +
                `≠ local tip ${prevHash.slice(0, 8)}… at #${prev.height}`
              );
            }
            if (!isFreshStart && compareChains(peerTip, localTip) > 0) {
              // Forked tip can't be appended incrementally. Try a cheap bounded reorg
              // (splice at the common ancestor within FINALITY_DEPTH) BEFORE escalating to a
              // full chain re-download — the full resync blocks the event loop across
              // hundreds of blocks and orphans in-flight jobs/payments (multi-miner churn).
              const stallHealed = await this._tryBoundedReorg(bestPeer, bestHeight);
              if (stallHealed) {
                console.log('[DAI-Miner] [Sync] Incremental stall healed via bounded reorg — chains converged.');
                return;
              }
              console.warn(`[DAI-Miner] Incremental sync stalled at height ${localChainHeight} — full resync from ${bestLabel}`);
              isFreshStart = true;
              isFork = true;
              localHeight = -1;
              anchorHeight = -1;
              downloadedBlocks.length = 0;
              chunkRetries = 0;
              continue;
            }
            break;
          }
        }
        localHeight = to;
        chunkRetries = 0;
      } catch (e) {
        chunkRetries++;
        console.warn(`[DAI-Miner] Chunk fetch failed (attempt ${chunkRetries}/${MAX_CHUNK_RETRIES}):`, e.message);
        if (chunkRetries >= MAX_CHUNK_RETRIES) {
          console.warn(`[DAI-Miner] Giving up on chunk ${from}-${to} after ${MAX_CHUNK_RETRIES} attempts`);
          break;
        }
      }
    }

    let freshStartApplied = false;
    if (isFreshStart && downloadedBlocks.length > 0) {
      // Never validate/apply an incomplete download: replacing the chain with a
      // partial prefix would truncate local history. Abort and retry next cycle.
      const lastDownloaded = downloadedBlocks[downloadedBlocks.length - 1]?.height ?? -1;
      if (lastDownloaded < bestHeight) {
        console.warn(`[DAI-Miner] Full sync incomplete (got up to ${lastDownloaded} of ${bestHeight}) — aborting, will retry next cycle`);
        return;
      }
      const parsed = downloadedBlocks.map(b => DAIBlock.fromJSON ? DAIBlock.fromJSON(b) : new DAIBlock(b));

      // effectiveAnchorHeight: where to splice. Starts as anchorHeight (fork anchor),
      // overridden to -1 if anchor check fails (full replacement).
      let effectiveAnchorHeight = anchorHeight;

      // For partial reorg: verify the first downloaded block links to our local anchor.
      // Use stored blockHash (set at mining time) if available; fall back to recomputing.
      // If it doesn't link, the fork is deeper — fall back to full fresh start.
      if (anchorHeight >= 0) {
        const anchorIdx = anchorHeight - chainOffset;
        const anchor = this.chain[anchorIdx];
        const anchorHash = anchor?.blockHash || anchor?.getHashSync();
        if (!anchor || parsed[0].previousHash !== anchorHash) {
          // Anchor didn't link — try a cheap bounded reorg (deeper common-ancestor search
          // within FINALITY_DEPTH) before falling back to the event-loop-blocking full
          // chain re-download.
          const anchorHealed = await this._tryBoundedReorg(bestPeer, bestHeight);
          if (anchorHealed) {
            console.log('[DAI-Miner] [Sync] Anchor mismatch healed via bounded reorg — chains converged.');
            return;
          }
          console.warn(`[DAI-Miner] Partial reorg anchor mismatch at ${anchorHeight} — falling back to full resync`);
          // Re-download the full chain from genesis
          downloadedBlocks.length = 0;
          let h = -1;
          let fullResyncRetries = 0;
          while (h < bestHeight) {
            const from = h + 1;
            const to   = Math.min(from + CHUNK - 1, bestHeight);
            try {
              const bs = await bestPeer.get(`/chain/blocks?from=${from}&to=${to}`, 60000);
              if (!Array.isArray(bs) || bs.length === 0) break;
              downloadedBlocks.push(...bs);
              h = to;
              fullResyncRetries = 0;
            } catch (e) {
              fullResyncRetries++;
              console.warn(`[DAI-Miner] Full resync chunk failed (attempt ${fullResyncRetries}/3):`, e.message);
              if (fullResyncRetries >= 3) break;
            }
          }
          // Same incomplete-download guard for the re-download: a partial prefix
          // must never replace the local chain.
          const lastRedownloaded = downloadedBlocks[downloadedBlocks.length - 1]?.height ?? -1;
          if (lastRedownloaded < bestHeight) {
            console.warn(`[DAI-Miner] Full resync incomplete (got up to ${lastRedownloaded} of ${bestHeight}) — aborting, will retry next cycle`);
            return;
          }
          // Re-parse for the outer apply block below
          parsed.length = 0;
          parsed.push(...downloadedBlocks.map(b => DAIBlock.fromJSON ? DAIBlock.fromJSON(b) : new DAIBlock(b)));
          // Force full replacement (no anchor)
          effectiveAnchorHeight = -1;
        }
      }

      {
        // ── Finality gate (full-resync path) ──────────────────────────────────
        // A deep fork can bypass reorgTo and land here as a full/anchored
        // replacement. Apply the same rule: a synced node must not discard history
        // deeper than FINALITY_DEPTH, and must not adopt a chain that contradicts a
        // verified checkpoint. `effectiveAnchorHeight` (-1 = full replace) is the
        // last block kept. Being merely behind is an append, not a reorg, and does
        // not reach this block, so legitimate catch-up is unaffected.
        const finReplace = evaluateReorg({
          localTipHeight: localChainHeight,
          forkHeight: effectiveAnchorHeight,
          finalityDepth: FINALITY_DEPTH,
          allowDeep: this._allowDeepReorg,
        });
        if (!finReplace.allowed) {
          console.warn(`[DAI-Miner] ⛔ Resync REJECTED by finality rule: ${finReplace.reason}. ` +
            `Wipe ~/.dai-miner/chain or set DAI_ALLOW_DEEP_REORG=1 to recover.`);
          return;
        }
        if (this.finalizedCheckpoint &&
            !chainHonorsCheckpoint(parsed, this.finalizedCheckpoint,
              b => (b.blockHash || b.getHashSync()))) {
          console.warn(`[DAI-Miner] ⛔ Resync REJECTED: downloaded chain conflicts with finalized ` +
            `checkpoint #${this.finalizedCheckpoint.height} (${this.finalizedCheckpoint.hash.slice(0, 12)}…)`);
          return;
        }

        const anchorIdx = effectiveAnchorHeight >= 0 ? effectiveAnchorHeight - chainOffset : -1;
        const prefix = effectiveAnchorHeight >= 0 ? this.chain.slice(0, anchorIdx + 1) : [];
        const isFullReplacement = effectiveAnchorHeight < 0;
        // Full replacement bootstraps from a configured bootnode whose deep history has
        // known gaps/duplicate heights — strict linkage can never pass there, so use the
        // bootstrap validator (dedupe + gap tolerance + strict recent tail). Partial
        // reorgs splice recent contiguous blocks and keep full strict validation.
        const chainCheck = isFullReplacement
          ? validateBootstrapChain(parsed)
          : validateBlockChain(parsed, prefix, { extended: false, skipPoW: true });
        if (!chainCheck.valid) {
          console.warn(`[DAI-Miner] Fresh-start sync rejected at #${chainCheck.height} (${chainCheck.reason})`);
          return;
        }
        if (isFullReplacement && chainCheck.gaps > 0) {
          console.warn(`[DAI-Miner] Bootstrap chain has ${chainCheck.gaps} known gap(s) in deep history — tolerated (matches canonical chain)`);
        }
        this.chain = isFullReplacement
          ? chainCheck.chain
          : [...prefix, ...parsed];
        const appliedBlocks = isFullReplacement ? chainCheck.chain : parsed;
        for (const b of appliedBlocks) {
          for (const r of (b.jobResults || [])) {
            if (r.requestId && !this.minedRequestIds.has(r.requestId)) {
              this.minedRequestIds.add(r.requestId);
              this.totalJobsProcessed = (this.totalJobsProcessed || 0) + 1;
            }
          }
        }
        this.currentDifficulty = getNextDifficulty(this.chain);
        freshStartApplied = true;
      }
    }

    // Only save and rebuild when the chain was actually replaced.
    // Incremental blocks are persisted per-block via saveBlock() inside the loop above.
    // Rebuilding balances from 49k+ blocks takes 30-120s — never do it speculatively.
    if (freshStartApplied) {
      await this.chainStore.saveChainAsync(this.chain);
      await this._rebuildBalancesFromChain();
      this._balancesRebuiltThisSync = true;
    } else if (!this._balancesRebuiltThisSync) {
      await this._refreshTxLedger();
    }

    console.log(`[DAI-Miner] Chain sync complete — height ${this.chain[this.chain.length - 1]?.height ?? this.chain.length - 1}`);
  }

  /**
   * Node Discovery: Register with bootnodes and fetch list of active peers.
   * This allows miners to discover each other without hardcoding IPs.
   */
  async discoverAndRegisterWithBootnodes() {
    if (!this.config.bootnodes || this.config.bootnodes.length === 0) return;

    const walletAddr = this.config.daiWallet || this.config.wallet;
    const ts = Date.now();
    // Kept in the signed registration body so current bootnodes still verify it.
    // The Proof-of-Human signal list is gone, so the value is empty.
    const methodsHash = '';

    // Wait for the benchmark if it hasn't resolved yet (started in constructor in parallel
    // with start() steps; usually done by now but not guaranteed on slow GPU probes).
    if (this.tflops == null && this._tflopsPromise) {
      this.tflops = await Promise.race([
        this._tflopsPromise,
        new Promise(r => setTimeout(() => r(null), 8000)),
      ]);
    }

    // Resolve our public host once (auto-detect + reachability probe unless an
    // explicit host is configured) so reachable nodes register with zero config.
    await this._resolvePublicHost();

    const walletApiPort = this.config.walletApiPort || 3456;
    const p2pPort = this.config.p2pPort || null;

    // Reachable when we resolved a public host (explicit config or a successful
    // dial-back probe). Otherwise we're behind NAT: register as a follower
    // (reachable:false), which the bootnode accepts and reaches via the /inbox
    // relay instead of trying to dial us. Advertise our observed public IP for
    // display only — it's never dialed while reachable:false.
    const reachable = !!this._publicHost;
    const advertisedHost = reachable ? this._getPublicHost() : (this._observedIp || 'localhost');
    const baseInfo = {
      wallet: walletAddr,
      host: advertisedHost,
      walletApiPort,
      p2pPort,
      timestamp: ts,
      methodsHash,
      tflops: this.tflops || null,
    };
    if (!reachable) baseInfo.reachable = false;

    // Attach proof that we are a real running dai-miner node (possess local wallet privkey)
    let registerPayload = { ...baseInfo };
    if (this.identityWallet && typeof this.identityWallet.sign === 'function') {
      // Must match the bootnode's buildPeerRegistrationMessage byte-for-byte.
      const toSign = JSON.stringify({
        wallet: baseInfo.wallet,
        host: baseInfo.host,
        timestamp: ts,
        methodsHash,
        walletApiPort,
        p2pPort,
        ...(reachable ? {} : { reachable: false }),
      });
      registerPayload.signingPublicKey = this.identityWallet.signingPublicKey;
      registerPayload.signature = this.identityWallet.sign(toSign);
    }

    console.log(`[DAI-Miner] Registering with bootnode(s): ${this.config.bootnodes.join(', ')}`);
    console.log(`[DAI-Miner] Register payload: wallet=${registerPayload.wallet} host=${registerPayload.host} ` +
      `mode=${reachable ? 'public-peer' : 'follower(relay)'} signed=${!!registerPayload.signature}`);

    for (const bootnode of this.config.bootnodes) {
      const base = bootnode.endsWith('/') ? bootnode : bootnode + '/';

      try {
        const regRes = await fetch(`${base}register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(registerPayload),
        });
        const regBody = await regRes.json().catch(() => ({}));
        if (!regRes.ok) {
          console.warn(`[DAI-Miner] Bootnode rejected registration (${regRes.status}): ${regBody.error || JSON.stringify(regBody)}`);
        } else {
          console.log(`[DAI-Miner] Registered with bootnode ${bootnode} — ${regBody.peersKnown ?? '?'} peers known`);
        }

        // Fetch current peer list
        const res = await fetch(`${base}peers`);
        if (res.ok) {
          const data = await res.json();
          this.knownPeers = (data.peers || []).filter(p =>
            p.wallet !== walletAddr
            && (!p.signingPublicKey || Wallet.isAddressBoundToSigningKey(p.wallet, p.signingPublicKey))
          );

          console.log(`[DAI-Miner] Discovered ${this.knownPeers.length} peers from ${bootnode}`);

          if (this.knownPeers.length > 0) {
            console.log('[DAI-Miner] Known peers:');
            this.knownPeers.forEach(p => {
              const v = p.signingPublicKey ? '✓verified' : 'unverified';
              console.log(`  - ${p.wallet?.slice(0,10)}... @ ${p.host}:${p.walletApiPort} [${v}]`);
            });
          }
        }
      } catch (err) {
        console.warn(`[DAI-Miner] Failed peer discovery with ${bootnode}:`, err.message);
      }
    }

    // Store for later use
    this.peers = this.knownPeers || [];

    // Publish own peer record to IPFS after a successful registration so
    // other miners can discover us even when the bootnode is offline later.
    if (this.peers.length >= 0 && this.ipfsSync) {
      this.ipfsSync.publishPeerRecord({
        wallet:        walletAddr,
        host:          this._getPublicHost(),
        walletApiPort: this.config.walletApiPort || 3456,
        methodsHash,
      }).catch(() => {});
    }
  }

  /**
   * NAT relay inbox poller. A follower (behind NAT, not directly dialable) can't
   * receive push-gossip, so it drains gossip queued for it on the bootnode via an
   * authenticated GET /inbox and feeds each envelope into the normal gossip
   * receiver — as if it had been pushed directly. A publicly-reachable node skips
   * this entirely (the poll body no-ops while a public host is resolved). Idempotent.
   */
  _startInboxPoll() {
    if (this._inboxTimer) return;
    if (!this.identityWallet || typeof this.identityWallet.sign !== 'function') return;
    const bootnodes = this.config.bootnodes || [];
    if (!bootnodes.length) return;

    const poll = async () => {
      if (this._publicHost) return; // reachable node gets gossip directly — no relay needed
      for (const bn of bootnodes) {
        const base = bn.replace(/\/$/, '');
        try {
          const ts = Date.now();
          const a = this._signBoardAction('inbox-poll', {}, ts);
          const qs = new URLSearchParams({
            wallet: a.wallet,
            signingPublicKey: a.signingPublicKey,
            signature: a.signature,
            timestamp: String(ts),
          });
          const res = await fetch(`${base}/inbox?${qs}`, { signal: AbortSignal.timeout(12_000) });
          if (!res.ok) continue; // 404 (old bootnode) / 403 — skip, retry next tick
          const { envelopes } = await res.json();
          if (Array.isArray(envelopes) && envelopes.length) {
            for (const env of envelopes) {
              try { await this.gossip.receive(env); } catch { /* malformed relayed envelope */ }
            }
          }
        } catch { /* bootnode unreachable — retry next tick */ }
      }
    };

    const intervalMs = this.config.inboxPollMs || 30_000;
    this._inboxTimer = setInterval(() => poll().catch(() => {}), intervalMs);
    poll().catch(() => {});
    console.log('[DAI-Miner] NAT relay inbox poll started (fallback) — receiving gossip via bootnode relay while behind NAT.');
  }

  /**
   * Persistent relay stream (Server-Sent Events). Every node — reachable or NAT'd
   * — holds an authenticated GET /stream open to each configured relay. The relay
   * pushes each gossip envelope down it live, so blocks/txs/jobs propagate to nodes
   * behind NAT instantly instead of on the next inbox poll. This is the primary
   * transport that makes home↔home (and VPS↔home) communication work without any
   * direct dialability. Envelopes are deduped + signature-verified by gossip.receive,
   * so overlap with the inbox-poll fallback or with multiple relays is harmless.
   * One long-lived reader per relay, with exponential-backoff reconnect.
   */
  /**
   * Direct peer-to-peer transport (Hyperswarm/HyperDHT).
   *
   * Deliberately not gated on bootnodes: the point of this transport is that two
   * NAT'd nodes anywhere in the world reach each other directly, with no server
   * in the data path. Failure is never fatal — the HTTP relay below still works,
   * so a node with no DHT reachability degrades to the old behaviour instead of
   * failing to start.
   */
  async _startSwarm() {
    if (this.swarm) return;
    if (this.config.swarm === false || process.env.DAI_NO_SWARM === '1') {
      console.log('[DAI-Miner] Swarm transport disabled by config — using bootnode relay only.');
      return;
    }
    const signingPrivateKey = this.identityWallet?.signingPrivateKey;
    if (!signingPrivateKey) {
      console.warn('[DAI-Miner] No signing key yet — swarm transport not started.');
      return;
    }
    try {
      this.swarm = new DAISwarm({
        signingPrivateKey,
        networkId: this.config.networkId || 'dai-mainnet',
        bootstrap: this.config.dhtBootstrap || null,
        // Cached alongside the other node state, following getBrainDataDir()'s
        // ~/.dai-miner convention.
        nodesFile: process.env.DAI_DHT_NODES_FILE
          || path.join(os.homedir(), '.dai-miner', 'dht-nodes.json'),
        // Envelopes arriving over the swarm go through exactly the same
        // verify/dedupe path as the HTTP ones, so the two transports overlap
        // harmlessly while the network upgrades.
        onEnvelope: (envelope) => {
          Promise.resolve(this.gossip.receive(envelope)).catch(() => {});
        },
        // Serve chain reads to peers directly, so a NAT'd node can sync from
        // another NAT'd node with no HTTP endpoint and no bootnode involved.
        onRequest: (path) => this._serveSwarmRead(path),
      });
      await this.swarm.start();
      // Leave the DHT cleanly on shutdown. Follows the same per-subsystem signal
      // pattern as the Kubo and Meilisearch daemons above; the existing SIGINT
      // handler calls process.exit, so this is best-effort rather than awaited.
      const stopSwarm = () => { try { this.swarm?.destroy(); } catch { /* */ } };
      process.on('SIGINT', stopSwarm);
      process.on('SIGTERM', stopSwarm);
    } catch (e) {
      console.warn(`[DAI-Miner] Swarm transport unavailable (${e.message}) — falling back to bootnode relay.`);
      this.swarm = null;
    }
  }

  /**
   * Read-only chain queries answered over the swarm. Mirrors the GET shapes of
   * the HTTP API so both transports return identical payloads and the sync path
   * does not care which one it is talking to.
   *
   * Read-only by construction: the path is matched against an explicit pattern
   * allowlist and anything else returns null, so a peer can never reach a
   * state-changing route through this channel.
   */
  async _serveSwarmRead(path) {
    if (typeof path !== 'string') return null;

    if (path === '/chain/tip') {
      const tip = this.chain[this.chain.length - 1];
      if (!tip) return null;
      // Field-for-field identical to the HTTP route, chainWork included: chain
      // selection compares these values across peers, so the same chain must
      // never score differently depending on which transport reported it.
      return {
        height: tip.height,
        hash: tip.getHashSync(),
        timestamp: tip.timestamp,
        chainWork: tip.chainWork || '0',
      };
    }

    const blocks = path.match(/^\/chain\/blocks\?from=(\d+)&to=(\d+)$/);
    if (blocks) {
      const from = Number(blocks[1]);
      let to = Number(blocks[2]);
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) return null;
      // Mirror the HTTP route exactly: clamp rather than reject, and select on
      // the canonical tip path. A plain height filter could hand back off-path
      // blocks from a stale fork, which the sync logic would then treat as
      // authoritative.
      const limit = 500;
      if (to - from + 1 > limit) to = from + limit - 1;
      return blocksOnTipPath(this.chain, from, to).map(b => (b.toJSON ? b.toJSON() : b));
    }

    return null;
  }

  async _stopSwarm() {
    if (!this.swarm) return;
    try { await this.swarm.destroy(); } catch { /* already down */ }
    this.swarm = null;
  }

  _startRelayStream() {
    if (this._relayStreams) return;
    if (!this.identityWallet || typeof this.identityWallet.sign !== 'function') return;
    const bootnodes = this.config.bootnodes || [];
    if (!bootnodes.length) return;
    this._relayStreams = new Map(); // base -> { stop }

    for (const bn of bootnodes) {
      const base = bn.replace(/\/$/, '');
      const state = { closed: false, backoff: 1000 };
      this._relayStreams.set(base, state);

      const connect = async () => {
        while (!state.closed) {
          let gotData = false;
          try {
            const ts = Date.now();
            const a = this._signBoardAction('stream-subscribe', {}, ts);
            const qs = new URLSearchParams({
              wallet: a.wallet,
              signingPublicKey: a.signingPublicKey,
              signature: a.signature,
              timestamp: String(ts),
            });
            const res = await fetch(`${base}/stream?${qs}`, {
              headers: { Accept: 'text/event-stream' },
              signal: (state.ctrl = new AbortController()).signal,
            });
            if (!res.ok || !res.body) {
              // 404 = old relay without /stream — fall back to inbox poll silently.
              if (res.status !== 404) console.warn(`[DAI-Miner] Relay stream ${base} → ${res.status}`);
              throw new Error(`stream ${res.status}`);
            }
            // A misrouted relay path (e.g. nginx serving the landing page for an
            // unmapped /stream) answers 200 with HTML. Without this check that
            // parses as an empty SSE stream, resets the backoff, and turns into a
            // 1 req/s hot loop while the node is silently deaf to all gossip.
            const ctype = res.headers.get('content-type') || '';
            if (!ctype.includes('text/event-stream')) {
              console.warn(`[DAI-Miner] Relay stream ${base} returned content-type "${ctype}" ` +
                `instead of text/event-stream — relay route is misconfigured, not an SSE endpoint.`);
              throw new Error('stream bad content-type');
            }
            console.log(`[DAI-Miner] Relay stream connected: ${base} (live gossip push)`);
            state.backoff = 1000;
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buf = '';
            while (!state.closed) {
              const { value, done } = await reader.read();
              if (done) break;
              gotData = true;
              buf += decoder.decode(value, { stream: true });
              // SSE frames are separated by a blank line.
              let idx;
              while ((idx = buf.indexOf('\n\n')) !== -1) {
                const frame = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                for (const line of frame.split('\n')) {
                  if (!line.startsWith('data:')) continue; // skip ':' comments/pings
                  const json = line.slice(5).trim();
                  if (!json) continue;
                  try {
                    const env = JSON.parse(json);
                    await this.gossip.receive(env);
                  } catch { /* malformed frame — ignore */ }
                }
              }
            }
          } catch { /* connection dropped — reconnect below */ }
          if (state.closed) break;
          // Reset backoff if the stream had been healthy; otherwise grow it.
          state.backoff = gotData ? 1000 : Math.min(state.backoff * 2, 30_000);
          await new Promise(r => setTimeout(r, state.backoff));
        }
      };
      connect().catch(() => {});
    }
    console.log('[DAI-Miner] Persistent relay streams started — live block/tx/job push via bootnode relay(s).');
  }

  _stopRelayStream() {
    if (!this._relayStreams) return;
    for (const state of this._relayStreams.values()) {
      state.closed = true;
      try { state.ctrl?.abort(); } catch { /* ignore */ }
    }
    this._relayStreams = null;
  }

  /**
   * Active reconnect watcher. Polls the first reachable bootnode every 30s; on a
   * down→up transition (internet came back) it immediately re-registers, re-discovers
   * peers, and triggers a chain re-sync — so the node rejoins within ~30s instead of
   * waiting for the 8-10 min periodic loops. Also logs the disconnect for visibility.
   */
  startConnectivityWatcher() {
    if (this._connectivityTimer) return;
    const bootnodes = this.config.bootnodes || [];
    if (!bootnodes.length) return;
    this._online = true; // we just connected in connectToNetwork()
    const CHECK_MS = 30_000;

    const probe = async () => {
      for (const bn of bootnodes) {
        try {
          const base = bn.replace(/\/$/, '');
          const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(8_000) });
          if (r.ok) return true;
        } catch { /* try next bootnode */ }
      }
      return false;
    };

    this._connectivityTimer = setInterval(async () => {
      if (this._reconnecting) return;
      const reachable = await probe();
      if (!reachable) {
        if (this._online) console.warn('[DAI-Miner] Network/bootnode unreachable — will auto-reconnect when restored.');
        this._online = false;
        return;
      }
      if (this._online) return; // still online, nothing to do
      // Transition offline → online: reconnect now.
      this._online = true;
      this._reconnecting = true;
      console.log('[DAI-Miner] Connection restored — re-registering, re-discovering peers, and re-syncing…');
      try {
        await this.discoverAndRegisterWithBootnodes();
        if (!this.peers.length) await this._discoverPeersFromIPFS();
        if (!this._syncInProgress) {
          this._syncInProgress = true;
          this._abortMining();
          try { await this.syncFromBootnodes(); } finally { this._syncInProgress = false; }
        }
        console.log(`[DAI-Miner] Reconnected — ${this.peers.length} peer(s), chain re-synced.`);
      } catch (e) {
        console.warn('[DAI-Miner] Reconnect attempt failed (will retry):', e.message);
        this._online = false; // force another attempt next tick
      } finally {
        this._reconnecting = false;
      }
    }, CHECK_MS);
  }

  /**
   * Poll the configured bootnode(s) for the signed finality checkpoint and adopt
   * it once verified. The checkpoint pins the finalized tip (bootnode tip minus
   * FINALITY_DEPTH); reorgTo + the resync path then refuse any branch that
   * rewrites at/below it. `checkpointPublicKey` in config pins the trusted signer;
   * without it the signature is still checked but any signer is accepted (the
   * local max-reorg-depth rule already protects a synced node on its own).
   */
  startCheckpointSync() {
    if (this._checkpointTimer) return;
    const bootnodes = this.config.bootnodes || [];
    if (!bootnodes.length) return;
    const pinnedPublicKey = this.config.checkpointPublicKey || null;
    const POLL_MS = 60_000;

    const pull = async () => {
      for (const bn of bootnodes) {
        try {
          const base = bn.replace(/\/$/, '');
          const r = await fetch(`${base}/checkpoint`, { signal: AbortSignal.timeout(8_000) });
          if (!r.ok) continue;
          const cp = await r.json();
          if (!cp || typeof cp.height !== 'number') continue;

          let pinnedMldsaKey = null;
          if (pinnedPublicKey && this.txLedger) {
            const pin = String(pinnedPublicKey).trim();
            const addr = pin.startsWith('dai') ? pin : Wallet.deriveAddressFromSigningKey(pin);
            if (addr) pinnedMldsaKey = this.txLedger.mldsaKeys.get(addr) || null;
          }
          const v = verifyCheckpoint(cp, { pinnedPublicKey, pinnedMldsaKey });
          if (!v.ok) {
            console.warn(`[DAI-Miner] Ignoring checkpoint from ${base}: ${v.reason}`);
            continue;
          }
          // Monotonic: never move the finalized point backwards.
          if (this.finalizedCheckpoint && cp.height <= this.finalizedCheckpoint.height) return;

          // If we already hold the block at the checkpoint height, its hash MUST
          // match — otherwise we are on a fork below finality and must not silently
          // advance the checkpoint over the conflict (surface it loudly instead).
          const local = this.chain.find(b => (b.height ?? -1) === cp.height);
          if (local) {
            const localHash = local.blockHash || local.getHashSync();
            if (localHash !== cp.hash) {
              console.error(`[DAI-Miner] ⛔ CHECKPOINT CONFLICT at #${cp.height}: local ` +
                `${localHash.slice(0, 12)}… vs signed ${cp.hash.slice(0, 12)}…. Local chain is on a ` +
                `finalized-orphan fork — manual recovery required (wipe ~/.dai-miner/chain).`);
              return;
            }
          }
          this.finalizedCheckpoint = { height: cp.height, hash: cp.hash };
          console.log(`[DAI-Miner] Finality checkpoint updated → #${cp.height} (${cp.hash.slice(0, 12)}…)`);
          return;
        } catch { /* try next bootnode */ }
      }
    };

    pull().catch(() => {});
    this._checkpointTimer = setInterval(() => pull().catch(() => {}), POLL_MS);
  }

  /**
   * IPFS peer discovery fallback — used when all bootnodes are unreachable.
   * Fetches the peer directory pinned to IPFS and merges it into this.peers.
   */
  async _discoverPeersFromIPFS() {
    if (!this.ipfsSync) return;
    const walletAddr = this.config.daiWallet || this.config.wallet;

    // Ensure we have the latest CIDs (reads from disk cache if bootnode is down)
    await this.ipfsSync.fetchLatestCIDs();

    const ipfsPeers = await this.ipfsSync.fetchPeerDirectory(walletAddr);
    if (!ipfsPeers.length) return;

    // Merge with existing peers — prefer IPFS entries for addresses we haven't seen
    const known = new Set(this.peers.map(p => p.wallet));
    const fresh = ipfsPeers.filter(p => !known.has(p.wallet));
    if (fresh.length) {
      this.peers = [...this.peers, ...fresh];
      console.log(`[DAI-Miner] Added ${fresh.length} peer(s) from IPFS directory (bootnode fallback)`);
    }
  }

  _getPublicHost() {
    // Explicit config wins; otherwise the auto-resolved value (set by
    // _resolvePublicHost). Falls back to 'localhost' — which the bootnode rejects
    // as non-public, so an unresolved node simply stays a follower/compute client.
    return process.env.DAI_PUBLIC_HOST || this.config.publicHost || this._publicHost || 'localhost';
  }

  /**
   * Auto-detect whether this node is publicly reachable, so it can register as a
   * peer with zero manual config. Steps: ask the bootnode our observed public IP
   * (/whoami), then have the bootnode dial us back (/probe). Only if the probe
   * succeeds do we adopt the public IP as our host — otherwise we're behind
   * NAT/firewall and must not advertise an unreachable address (which would put a
   * dead entry in /peers). An explicit DAI_PUBLIC_HOST / config.publicHost skips
   * all of this. Resolved once and cached.
   */
  async _resolvePublicHost() {
    if (this._publicHostResolved) return this._publicHost;
    const explicit = process.env.DAI_PUBLIC_HOST || this.config.publicHost;
    if (explicit) { this._publicHost = explicit; this._publicHostResolved = true; return explicit; }

    // A failed detection is NOT cached for the process lifetime — a bootnode that
    // was down at startup, or a port-forward added later, must be able to promote
    // this node to a public peer without a restart. Retry on a cooldown so we
    // don't re-probe on every registration cycle.
    if (this._publicHostRetryAt && Date.now() < this._publicHostRetryAt) return null;

    const port = this.config.walletApiPort || 3456;

    // Zero-config reachability: try to auto-open the port on the router (UPnP →
    // NAT-PMP) before probing. If the mapping (or an already-open port) works, the
    // /probe below succeeds and we register as a public peer with no user action.
    // Skippable with DAI_NO_UPNP=1. Never blocks startup on failure.
    if (process.env.DAI_NO_UPNP !== '1') {
      try {
        const fwd = await autoForwardPort(port, { description: 'DAI Miner' });
        if (fwd.ok) console.log(`[DAI-Miner] Auto-opened port ${port} via ${fwd.method.toUpperCase()}.`);
        else console.log(`[DAI-Miner] Auto port-forward not available (${fwd.reason}) — will verify direct reachability.`);
      } catch { /* best-effort */ }
    }

    for (const bootnode of (this.config.bootnodes || [])) {
      const base = bootnode.replace(/\/$/, '');
      try {
        const who = await fetch(`${base}/whoami`, { signal: AbortSignal.timeout(6000) })
          .then(r => (r.ok ? r.json() : null)).catch(() => null);
        const ip = who?.ip;
        if (!ip) {
          console.warn(`[DAI-Miner] Reachability: ${base}/whoami did not return an IP — trying next bootnode.`);
          continue;
        }
        this._observedIp = ip; // remember for follower registration display, even if not reachable
        const probe = await fetch(`${base}/probe?port=${port}`, { signal: AbortSignal.timeout(9000) })
          .then(r => (r.ok ? r.json() : null)).catch(() => null);
        if (probe?.reachable) {
          this._publicHost = ip;
          this._publicHostResolved = true;
          console.log(`[DAI-Miner] Auto-detected public address ${ip}:${port} (reachable) — registering as a public peer.`);
          return ip;
        }
        console.log(`[DAI-Miner] Not publicly reachable at ${ip}:${port} (NAT/firewall) — running as a follower/compute client. ` +
          `To appear as a public node, forward port ${port} or set DAI_PUBLIC_HOST. ` +
          `Will re-check in ${Math.round(PUBLIC_HOST_RETRY_MS / 60000)} min.`);
        this._publicHost = null;
        this._publicHostRetryAt = Date.now() + PUBLIC_HOST_RETRY_MS;
        return null;
      } catch { /* try next bootnode */ }
    }
    // Every bootnode failed to give us an observed IP. Stay a follower for now,
    // but re-check later — this is the transient case (bootnode restarting), not
    // a verdict about our own reachability.
    console.warn('[DAI-Miner] Reachability: no bootnode returned an observed IP — ' +
      `staying a follower, re-checking in ${Math.round(PUBLIC_HOST_RETRY_MS / 60000)} min.`);
    this._publicHost = null;
    this._publicHostRetryAt = Date.now() + PUBLIC_HOST_RETRY_MS;
    return null;
  }

  _initBrainSync() {
    if (this.brainSync) return;
    const brainDataDir = getBrainDataDir();
    if (!brainDataDir) return;
    fs.mkdirSync(brainDataDir, { recursive: true });
    this.brainSync = new BrainSync({
      brainDataDir,
      identityWallet: this.identityWallet,
      walletApiPort: this.config.walletApiPort || 3456,
    });
    console.log('[DAI-Miner] BrainSync initialized');
  }

  async connectToNetwork() {
    // Real version: libp2p, gossipsub, or simple WebSocket mesh between miners
    console.log('[DAI-Miner] Connecting to network...');

    // Connect any configured external MCP servers so the chat model can use
    // their tools. Independent of bootnodes; best-effort, non-blocking.
    this._initMcp().catch(() => {});

    // Initialize brain sync (needs brain data dir set by first compute call,
    // but we do a best-effort init here — it will be re-tried on first API call)
    this._initBrainSync();

    if (this.config.bootnodes?.length > 0) {
      console.log(`[DAI-Miner] Bootnodes: ${JSON.stringify(this.config.bootnodes)}`);

      await this.discoverAndRegisterWithBootnodes();

      // If we got no peers from the bootnode, try the IPFS peer directory
      if (!this.peers.length) {
        console.log('[DAI-Miner] No peers from bootnode — trying IPFS peer directory fallback');
        await this._discoverPeersFromIPFS();
      }

      // Pull brain events accumulated on the bootnode since our last sync
      if (this.brainSync) {
        const brain = await getBrain().catch(() => null);
        await this.brainSync.pullFromBootnodes(this.config.bootnodes, brain);
      }

      // Refresh CIDs for brain pinning (chain catch-up already bootstrapped in syncChain)
      await this.ipfsSync.fetchLatestCIDs();

      // Start periodic brain pinning
      this.ipfsSync.startPeriodicBrainSync();

      // Re-register every 8 minutes; fall back to IPFS if bootnode is down
      setInterval(async () => {
        const before = this.peers.length;
        await this.discoverAndRegisterWithBootnodes();
        if (!this.peers.length && before === 0) {
          await this._discoverPeersFromIPFS();
        }
      }, 8 * 60 * 1000);

      // Re-sync brain events every 5 minutes (picks up any events we missed)
      setInterval(async () => {
        if (!this.brainSync) this._initBrainSync();
        if (this.brainSync) {
          const brain = await getBrain().catch(() => null);
          await this.brainSync.pullFromBootnodes(this.config.bootnodes, brain);
        }
      }, 5 * 60 * 1000);

      // Periodic chain re-sync: catch forks and missing blocks that accumulate at runtime
      this._syncInProgress = false;
      setInterval(async () => {
        if (this._syncInProgress) return;
        this._syncInProgress = true;
        this._abortMining();
        try { await this.syncFromBootnodes(); } catch { /* ignore */ }
        this._syncInProgress = false;
      }, 10 * 60 * 1000);

      // Active reconnect: the loops above heal slowly (8-10 min). This watcher
      // polls bootnode reachability every 30s and, the moment the connection is
      // restored after being down, immediately re-registers, re-discovers peers,
      // and re-syncs the chain instead of waiting for the next scheduled tick.
      this.startConnectivityWatcher();

      // Primary transport: hold a persistent SSE stream to each relay so every
      // node (reachable or NAT'd) receives blocks/txs/jobs pushed live — this is
      // what makes home↔home and VPS↔home propagation work without direct dials.
      this._startRelayStream();

      // Fallback for relays without /stream (older bootnodes) and to catch up on
      // anything missed between reconnects. Deduped against the stream by id.
      this._startInboxPoll();

      // Pull the bootnode-signed finality checkpoint so deep reorgs below it are
      // refused even on a freshly-started or eclipsed node.
      this.startCheckpointSync();
    } else {
      console.log('[DAI-Miner] No bootnodes configured — running in local/dev mode only');
    }

    // Direct peer-to-peer transport — intentionally OUTSIDE the bootnode gate.
    // A node with no bootnodes configured can still find peers and sync via the
    // DHT; that independence is the entire point of this transport.
    await this._startSwarm();

    // Drop in-progress work when another miner wins a job
    this.gossip.subscribe('new-result', ({ requestId }) => {
      if (requestId) this.minedRequestIds.add(requestId);
    });

    // Accept transactions gossiped by peers
    this.gossip.subscribe('new-tx', (txData) => {
      try {
        const tx = DAITransaction.fromJSON(txData);
        this.txMempool.submit(tx); // silently ignores duplicates / invalid
      } catch { /* malformed tx */ }
    });

    // Subscribe to new blocks from the network
    this.gossip.subscribe('new-block', (blockData, from) => {
      this.handleIncomingBlock(blockData, from);
    });

    // Layer 6: relay and apply skill proposals from peers
    this.gossip.subscribe('skill-proposed', (transition) => {
      if (transition?.manifest?.id) {
        const safeId = normalizeSkillId(transition.manifest.id);
        if (!safeId) {
          console.warn(`[DAI-Miner] Rejected skill proposal with invalid id: ${transition.manifest.id}`);
          return;
        }
        const safeTransition = {
          ...transition,
          manifest: { ...transition.manifest, id: safeId },
          networkSourced: true,
        };
        skillsManager.processTransition(safeTransition);
        this.pendingBrainTransitions.push(safeTransition);
        // Every node stores the bytes. This node runs them only when the switch is on.
        try {
          const brainDir = getBrainDataDir();
          const skillsDir = path.join(brainDir, 'skills');
          writeSkillFile(skillsDir, safeTransition.manifest, transition.code || null, transition.context || '');
          console.log(`[DAI-Miner] Persisted skill ${safeId} to ${skillsDir} (runs only if this node enables it)`);
        } catch (err) {
          console.warn('[DAI-Miner] Failed to persist skill to disk:', err.message);
        }
      }
    });

    // Audit result from a peer miner — proposer's node finalizes balance + skill broadcast
    this.gossip.subscribe('skill-audit-result', (verdict) => {
      this._applySkillAuditResult(verdict, null);
    });

    // A peer completed this job — drop it from our pending queue and move on
    this.gossip.subscribe('job-claimed', ({ jobId }) => {
      if (!jobId) return;
      this.jobQueue.completed.add(jobId);
      this.jobQueue.removeJob(jobId);
      const idx = this._pendingJobQueue.findIndex(j => j.id === jobId);
      if (idx !== -1) {
        this._pendingJobQueue.splice(idx, 1);
        console.log(`[DAI-Miner] Job ${jobId} claimed by peer — removed from pending queue (${this._pendingJobQueue.length} remaining)`);
      }
      this._liveClaims.delete(jobId); // done — free the race-slot bookkeeping
    });

    // A peer has started (not finished) racing a paid job — the gossip-side
    // equivalent of job-board.js's claim(). Used only to bound concurrent racers
    // to RACE_REPLICAS before *we* start computing (see _startJob); it never stops
    // or cancels a run already in progress — that's still first-result-wins via
    // 'job-result' below.
    this.gossip.subscribe('job-claim-intent', ({ jobId, claimant, ts }) => {
      this._recordClaim(jobId, claimant, ts);
    });

    // First-result-wins. The first miner to finish publishes 'job-result'; it
    // reaches everyone — including a NAT'd requester via the bootnode /inbox relay
    // — so the requester gets the FASTEST answer, not whichever node it happens to
    // be able to dial. Every other node: (a) adopts the result for local polling /
    // chain-history parity, and (b) stops computing this job (drops it from the
    // queue; flags an in-flight run to cancel + skip settlement). Settlement still
    // goes to the winner alone — a superseded run neither overwrites the result nor
    // emits job-settled (see computeAndSubmitJob), and the escrow guard makes a
    // near-simultaneous double-settle a no-op on replay.
    this.gossip.subscribe('job-result', ({ jobId, result, miner, receipt }) => {
      if (!jobId || !result || !result.verdict) return;
      const rec = this.jobResults?.get(jobId);
      if (rec && rec.status === 'done' && rec.result) return;   // already have a winner — ignore
      if (rec) {
        rec.result = result;
        if (receipt) rec.receipt = receipt;
        rec.status = 'done';
        rec.resultMiner = miner || null; // who computed it — needed for fan-out contribution payouts
        rec.updatedAt = Date.now();
      }
      this.jobQueue.completed.add(jobId);
      this.jobQueue.removeJob(jobId);
      const idx = this._pendingJobQueue.findIndex(j => j.id === jobId);
      if (idx !== -1) this._pendingJobQueue.splice(idx, 1);
      if (this._activeJobIds.has(jobId)) this._supersededJobs.add(jobId);  // cancel the in-flight run
      this._liveClaims.delete(jobId); // done — free the race-slot bookkeeping
    });

    // Job lifecycle transitions — economic types must originate locally, not via gossip
    this.gossip.subscribe('job-transition', (t) => {
      if (!t?.type || !t?.jobId) return;
      if (['job-escrow', 'job-settled', 'job-timeout'].includes(t.type)) return;
      const key = `${t.jobId}:${t.type}`;
      if (this._gossipedJobTransitions.has(key)) return;
      this._gossipedJobTransitions.add(key);
      this.pendingBrainTransitions.push(t);
    });

    // Skill result hash from any miner — include in chain for audit trail
    this.gossip.subscribe('skill-result-hash', (t) => {
      if (!t?.jobId) return;
      const key = `${t.jobId}:skill-result-hash`;
      if (this._gossipedJobTransitions.has(key)) return;
      this._gossipedJobTransitions.add(key);
      this.pendingBrainTransitions.push({ type: 'skill-result-hash', ...t });
    });

    // A signed rating waits for a block. Gossip does not move the score.
    this.gossip.subscribe('job-feedback', (transition) => {
      if (!transition?.jobId) return;
      if (this._feedbackAlreadyQueued(transition.jobId)) return;
      const signed = verifyFeedbackSignature(transition);
      if (!signed.ok) return;
      feedbackStore.apply(transition);
      this.pendingBrainTransitions.push(transition);
      this._persistPendingTransitions();
    });

    // Graduation is removed. A stake or unstake gossip must not move a balance.
    this.gossip.subscribe('skill-staked', () => {});
    this.gossip.subscribe('skill-unstaked', () => {});

    // A program record is stored on every node. The artifact is not.
    this.gossip.subscribe('program-published', (record) => {
      try {
        const root = getBrainDataDir();
        if (!root || !record) return;
        ingestProgram(root, record);
      } catch (err) {
        console.warn('[DAI-Miner] program-published ignored:', err.message);
      }
    });
    this.gossip.subscribe('program-op', (op) => {
      try {
        if (!op?.programId || !op?.roomId) return;
        const log = this._programStateLog(op.programId, op.roomId);
        if (!log) return;
        const result = log.applyRemote(op);
        if (result?.desync) {
          console.warn(`[DAI-Miner] program ${op.programId} room ${op.roomId} desync`);
        }
      } catch (err) {
        console.warn('[DAI-Miner] program-op ignored:', err.message);
      }
    });

    // P2P exchange order/trade sync
    this.gossip.subscribe('p2p-order', (order) => {
      const v = verifyP2PAuthBlob(order?._auth, (addr) => this.txLedger?.mldsaKeys?.get(addr) || null);
      if (!v.ok) return;
      if (order.maker && order.maker !== v.address) return;
      try { this.p2pOrderStore.ingestGossipOrder(order); } catch { /* ignore malformed */ }
    });
    this.gossip.subscribe('p2p-trade', (trade) => {
      const v = verifyP2PAuthBlob(trade?._auth, (addr) => this.txLedger?.mldsaKeys?.get(addr) || null);
      if (!v.ok) return;
      if (trade.taker && trade.taker !== v.address && trade.maker && trade.maker !== v.address) return;
      try { this.p2pOrderStore.ingestGossipTrade(trade); } catch { /* ignore malformed */ }
    });
    this.gossip.subscribe('p2p-referral', (m) => {
      if (!m?.address || !m?.referrer) return;
      const v = verifyP2PAuthBlob(m._auth, (addr) => this.txLedger?.mldsaKeys?.get(addr) || null);
      if (!v.ok || v.address !== m.address) return;
      try { this.p2pReferral.applyReferralFromGossip(m.address, m.referrer); } catch { /* ignore */ }
    });
    // Signed escrow movements — any miner can include these in the next block.
    // Do not apply RAM here: the origin already did, and everyone else applies
    // from the block. Unverified objects are dropped (fund-theft otherwise).
    this.gossip.subscribe('p2p-transition', (t) => {
      const v = verifyGossipedP2PTransition(t, (addr) => this.txLedger?.mldsaKeys?.get(addr) || null);
      if (!v.ok) return;
      this._queueP2PTransition(t, { appliedLocally: false });
    });
    // Session channel. RAM does not move until the block applies the transition.
    this.gossip.subscribe('channel-transition', (t) => {
      if (!verifyChannelTransition(t, (addr) => this.txLedger?.mldsaKeys?.get(addr) || null)) return;
      this._queueP2PTransition(t, { appliedLocally: false });
    });

    // Layer 3: P2P block requests — serve block ranges to any peer that asks
    this.gossip.subscribe('block-request', ({ fromHeight, toHeight, requesterId }) => {
      if (!fromHeight || !toHeight || requesterId === this.config.wallet) return;
      const blocks = this.chain
        .filter(b => b.height >= fromHeight && b.height <= toHeight)
        .map(b => b.toJSON());
      if (blocks.length) {
        this.gossip.publish('block-response', { blocks, requesterId }).catch(() => {});
      }
    });

    this.gossip.subscribe('block-response', ({ blocks, requesterId }) => {
      if (requesterId !== this.config.wallet) return;
      if (!Array.isArray(blocks)) return;
      for (const blockData of blocks) {
        this.handleIncomingBlock(blockData, 'peer-block-response');
      }
    });

  }

  /**
   * Handle a block received from the network (basic syncing logic)
   */
  async handleIncomingBlock(blockData, from) {
    try {
      // Don't mutate the chain from gossip while a batch sync is applying blocks
      // (the sync loop now yields to the event loop between blocks). Anything we
      // skip here is re-fetched by the sync itself or the next sync cycle.
      if (this._syncInProgress) return;
      const newBlock = DAIBlock.fromJSON(blockData);
      const currentHeight = this.chain[this.chain.length - 1]?.height ?? this.chain.length - 1;
      const tipHash = this.chain[this.chain.length - 1].getHashSync();

      // Reject blocks whose genesis ancestor can't possibly match ours.
      // A block at height 0 from a peer is only valid if its hash matches our genesis.
      if (newBlock.height === 0) {
        const localGenesis = this.chain.find(b => b.height === 0);
        if (localGenesis && newBlock.getHashSync() !== localGenesis.getHashSync()) {
          console.warn(`[DAI-Miner] Rejected genesis block from ${from} — different network (hash mismatch)`);
          return;
        }
      }

      // Always reject invalid signatures
      if (newBlock.minerSignature && !newBlock.verifySignature()) {
        console.warn(`[DAI-Miner] Block #${newBlock.height} invalid signature — rejected`);
        return;
      }

      // Never trust gossiped chainWork — verify PoW and recompute from parent.
      const parent = findParentBlock(this.chain, newBlock);
      if (parent) {
        const parentIdx = this.chain.indexOf(parent);
        const chainPrefix = this.chain.slice(0, parentIdx + 1);
        const check = validateBlock(newBlock, { parent, chainPrefix });
        if (!check.valid) {
          console.warn(`[DAI-Miner] Block #${newBlock.height} rejected (${check.reason}) from ${from?.slice(0, 8)}`);
          return;
        }
      } else if (newBlock.height > 0) {
        const powCheck = validateBlockPowOnly(newBlock);
        if (!powCheck.valid) {
          console.warn(`[DAI-Miner] Block #${newBlock.height} rejected (${powCheck.reason}) from ${from?.slice(0, 8)}`);
          return;
        }
      }

      if (newBlock.height === currentHeight + 1 && newBlock.previousHash === tipHash) {
        // ── Happy path: extends our current tip ─────────────────────────────
        if (await this._acceptBlock(newBlock, from, { checkStateRoot: true })) {
          this._drainOrphans(newBlock.getHashSync());
        }

      } else if (newBlock.height === currentHeight + 1 && newBlock.previousHash !== tipHash) {
        // ── Fork at same height: competing block ─────────────────────────────
        // Keep the block with more cumulative work (longest/heaviest chain rule)
        const ourTip = this.chain[this.chain.length - 1];
        if (compareChains(newBlock, ourTip) > 0) {
          console.log(`[DAI-Miner] Fork: incoming block #${newBlock.height} wins work/hash tie-break — switching`);
          await this.reorgTo([newBlock]);
        } else {
          // Put in orphan pool; may become canonical if a longer chain follows
          this._storeOrphan(newBlock);
        }

      } else if (newBlock.height <= currentHeight) {
        // ── Old block: only consider if it anchors a heavier chain ───────────
        this._storeOrphan(newBlock);

      } else {
        // ── We're behind (gap) — add to orphan pool and sync via peers + bootnodes
        this._storeOrphan(newBlock);
        // Debounce: don't spam sync requests for the same gap (e.g. fast miner flooding blocks)
        const now = Date.now();
        if (!this._lastBlockSyncAt || now - this._lastBlockSyncAt > 30_000) {
          this._lastBlockSyncAt = now;
          console.log(`[DAI-Miner] Behind (peer at ${newBlock.height}, we at ${currentHeight}) — syncing`);
          this.gossip.publish('block-request', {
            fromHeight: currentHeight + 1,
            toHeight: newBlock.height - 1,
            requesterId: this.config.wallet,
          }).catch(() => {});
          this.requestBlockSync(newBlock.height);
        }
      }
    } catch (err) {
      console.warn(`[DAI-Miner] Failed to process incoming block from ${from}:`, err.message);
    }
  }

  // Apply all state mutations from a block (transactions, rewards, state transitions).
  // Called by _appendBlock (live path) and syncFromBootnodes (batch sync path).
  // Does NOT push to this.chain or touch difficulty — caller handles those.
  _applyBlockState(block) {
    const appliedTxHashes = [];
    for (const txData of (block.transactions || [])) {
      const tx = DAITransaction.fromJSON(txData);
      const pinnedSpend = Wallet.authorizeSignature(
        tx.signingPublicKey, tx.txHash, tx.signature,
        tx.mldsaPublicKey, tx.mldsaSignature,
        this.txLedger?.mldsaKeys?.get(tx.from) || null,
      );
      if (pinnedSpend) continue;
      const result = this.walletManager.applyTransaction(tx);
      if (result === true) {
        const txCur = tx.currency || 'DAI';
        appliedTxHashes.push(tx.txHash);
        this.balanceJournal.record(block.height, tx.from, -(tx.amount + tx.fee), 1, tx.txHash, txCur);
        this.balanceJournal.record(block.height, tx.to, tx.amount, 0, tx.txHash, txCur);
        if (tx.fee > 0 && block.minerWallet) {
          this.walletManager.credit(block.minerWallet, tx.fee, txCur);
          this.balanceJournal.record(block.height, block.minerWallet, tx.fee, 0, tx.txHash, txCur);
        }
        this.submissionHistory.push({
          id: tx.txHash, type: 'send', from: tx.from, to: tx.to,
          amount: tx.amount, fee: tx.fee || 0, currency: txCur, timestamp: tx.timestamp,
          blockHeight: block.height, status: 'mined',
        });
      } else {
        console.warn(`[DAI-Miner] Tx ${tx.txHash.slice(0,12)} failed in block #${block.height}: ${result}`);
      }
    }
    if (appliedTxHashes.length) this.txMempool.onBlockApplied(appliedTxHashes);

    for (const r of (block.jobResults || [])) {
      if (r.requestId && !this.minedRequestIds.has(r.requestId)) {
        this.minedRequestIds.add(r.requestId);
        this.totalJobsProcessed = (this.totalJobsProcessed || 0) + 1;
      }
    }
    const before = this.pendingValidResults.length;
    this.pendingValidResults = this.pendingValidResults.filter(r => !this.minedRequestIds.has(r.requestId));
    const dropped = before - this.pendingValidResults.length;
    if (dropped > 0) {
      this._persistPendingResults(); // durable queue: only drop rewards once mined
      console.log(`[DAI-Miner] Dropped ${dropped} pending result(s) already mined in block #${block.height}`);
    }

    this.processIncomingBlockRewards(block);

    // Credit coinbase rewards globally so every node tracks every wallet's balance.
    // processIncomingBlockRewards only credits this node's own wallet; this block
    // credits ALL miners/workers using the claim store to prevent double-crediting.
    const coinbase = block.coinbaseReward;
    if (coinbase && block.minerWallet) {
      if (coinbase.proposerReward > 0) {
        const key = `proposer-${block.height}`;
        if (this.rewardClaimStore.claimIfNotAlready(key)) {
          this.walletManager.credit(block.minerWallet, coinbase.proposerReward);
          this.balanceJournal.record(block.height, block.minerWallet, coinbase.proposerReward, 0, key);
        }
      }
      for (const worker of (coinbase.workerRewards || [])) {
        if (worker.workerId && worker.amount > 0) {
          const key = RewardClaimStore.makeClaimKey(block.height, worker.workProofHash);
          if (this.rewardClaimStore.claimIfNotAlready(key)) {
            this.walletManager.credit(worker.workerId, worker.amount);
            this.balanceJournal.record(block.height, worker.workerId, worker.amount, 0, key);
          }
        }
      }
    }

    if (block.stateTransitions?.length && !this._appliedStateTransitionHeights.has(block.height)) {
      this._appliedStateTransitionHeights.add(block.height);
      for (const tx of block.stateTransitions) {
        this.processStateTransition(tx).catch(() => {});
      }
    }
    this._applyBlockReputation(block);
  }

  // Confirmed balance/nonce from the canonical in-memory ledger (coinbase + tx
  // replay), which never drifts from the chain. Per-wallet files are a cache that
  // can lag after reorgs/rebuilds, so they're only a fallback before the ledger
  // is built (early startup).
  _confirmedBalance(address, currency = 'DAI') {
    return this.txLedger ? this.txLedger.getBalance(address, currency) : this.walletManager.getAssetBalance(address, currency);
  }

  /** Non-DAI holdings for an address from the canonical ledger (wallet-file fallback). */
  _confirmedAssets(address) {
    return this.txLedger ? this.txLedger.getAssetBalances(address) : this.walletManager.getAssetBalances(address);
  }

  _confirmedNonce(address) {
    return this.txLedger ? this.txLedger.getNonce(address) : this.walletManager.getNonce(address);
  }

  // Replay canonical ledger from chain (coinbase + deduped txs + P2P escrow).
  async _refreshTxLedger() {
    this.txLedger = await replayChainLedgerAsync(this.chain, { applyP2P: true });
    this.txMempool.setSpentTxHashes(this.txLedger.spentTxHashes);
    this.walletManager?.setMldsaPins(this.txLedger.mldsaKeys);
    this._saveAccountBook();
  }

  _saveAccountBook() {
    try { this.accountBook?.save(accountsFromLedger(this.txLedger)); }
    catch (err) { console.warn('[DAI-Miner] Account book not saved:', err.message); }
  }

  _advanceTxLedger(block) {
    if (!this.txLedger) {
      this._refreshTxLedger();
      return;
    }
    const beforeSpent = new Set(this.txLedger.spentTxHashes);
    this.txLedger.applyBlock(block, { strict: false });
    for (const t of (block.stateTransitions || [])) {
      this.txLedger.applyP2PEscrowTransition(t, { height: block.height, miner: block.minerWallet });
      this._dropQueuedP2PTransition(t);
    }
    this._saveAccountBook();
    const newlySpent = [];
    for (const h of this.txLedger.spentTxHashes) {
      if (!beforeSpent.has(h)) newlySpent.push(h);
    }
    if (newlySpent.length) this.txMempool.markSpent(newlySpent);
  }

  /**
   * Quote one session tick, auto-sign it with the local key, queue the
   * channel-state transition, then run the call. A refusal returns the receipt
   * lines so far and does not run the call.
   */
  _sessionStep(input) {
    const wallet = this.identityWallet;
    if (!wallet?.autoSignChannelState) throw new Error('local wallet not found');
    return runSessionStep({
      ...input,
      sign: (step) => wallet.autoSignChannelState(step),
      gossip: (t) => { this._queueP2PTransition(t, { appliedLocally: true }); },
    });
  }

  /**
   * Run a job's exec block. Container languages stay inside the image named
   * by the allowance digest. wasm uses wasmtime on the host. The JS skill
   * runner is not called.
   */
  async _runExecJob(job) {
    const exec = job?.exec;
    let allowances = [];
    try { allowances = this._allowances().list(); } catch { allowances = []; }
    const channel = job?.channel || null;
    const channelId = job?.channelId || exec?.channelId || null;
    return runExec({
      exec,
      allowances,
      channel,
      channelId,
      quotedTick: job?.quotedTick || exec?.quotedTick || 1,
      now: Math.floor(Date.now() / 1000),
      step: channel ? (info) => this._sessionStep({
        channel,
        quotedTick: job?.quotedTick || exec?.quotedTick || 1,
        line: info.line,
        allowance: info.allowance,
        now: Math.floor(Date.now() / 1000),
        call: info.call,
        receiptLines: info.receiptLines || [],
      }) : null,
    });
  }

  _supplyAudit() {
    const ledger = this.txLedger || replayChainLedger(this.chain, { applyP2P: true });
    const inv = ledger.checkSupplyInvariant();
    const height = this.chain.length ? this.chain[this.chain.length - 1].height : 0;
    return {
      chainHeight: height,
      blockCount: this.chain.length,
      totalMinted: inv.totalMinted,
      totalBalances: inv.totalBalances,
      coinbaseDust: inv.coinbaseDust,
      supplyOk: inv.ok,
      delta: inv.delta,
      activeWallets: ledger.activeWalletCount(),
      spentTxCount: ledger.spentTxHashes.size,
    };
  }

  _balanceRebuildStatePath() {
    return path.join(os.homedir(), '.dai-miner', 'chain', 'balance-rebuild.json');
  }

  _getLastRebuiltHeight() {
    try {
      const raw = JSON.parse(fs.readFileSync(this._balanceRebuildStatePath(), 'utf8'));
      return Number(raw.height) || -1;
    } catch {
      return -1;
    }
  }

  _setLastRebuiltHeight(height) {
    try {
      fs.mkdirSync(path.dirname(this._balanceRebuildStatePath()), { recursive: true });
      fs.writeFileSync(this._balanceRebuildStatePath(), JSON.stringify({ height, at: Date.now() }));
    } catch (e) {
      console.warn('[DAI-Miner] Could not persist balance-rebuild state:', e.message);
    }
  }

  _chainTipHeight() {
    return this.chain.length > 0 ? (this.chain[this.chain.length - 1].height ?? this.chain.length - 1) : -1;
  }

  /** True when wallet files may be stale (chain grew significantly or was replaced).
   *  Skips the expensive 1000-wallet I/O pass on routine restarts (chain grew < 500 blocks)
   *  because _applyBlockState keeps wallet files consistent during normal operation.
   *  Full rebuild is only needed after fork recovery (handled by freshStartApplied path). */
  _needsBalanceRebuild() {
    const tip = this._chainTipHeight();
    const last = this._getLastRebuiltHeight();
    return tip - last > 500;
  }

  // Rebuild all wallet balances from scratch by replaying the current chain.
  // Called after fork recovery (fresh-start sync) to discard stale-fork balances.
  // Uses canonical tx-ledger replay (spent-tx dedup) so replay inflation is undone.
  // Async: yields to the event loop every 50 wallet I/O operations so HTTP stays live.
  async _rebuildBalancesFromChain() {
    console.log(`[DAI-Miner] Rebuilding wallet balances from ${this.chain.length} canonical blocks…`);

    const ledger = await replayChainLedgerAsync(this.chain, { applyP2P: true });
    this.txLedger = ledger;
    this.txIndex.rebuild(this.chain);
    this.txMempool.setSpentTxHashes(ledger.spentTxHashes);
    this.walletManager?.setMldsaPins(ledger.mldsaKeys);

    const balances = ledger.balances;
    const nonces   = ledger.nonces;

    // Clear claim store so replayed rewards aren't skipped
    this.rewardClaimStore.reset();
    const claimKeys = [];

    for (const block of this.chain) {
      const coinbase = block.coinbaseReward;
      if (coinbase && block.minerWallet) {
        if (coinbase.proposerReward > 0) {
          claimKeys.push(`proposer-${block.height}`);
        }
        for (const worker of (coinbase.workerRewards || [])) {
          if (worker.workerId && worker.amount > 0) {
            claimKeys.push(RewardClaimStore.makeClaimKey(block.height, worker.workProofHash));
          }
        }
      }
    }
    // Persist all claim keys in one write
    this.rewardClaimStore.markClaimedMany(claimKeys);

    // Flush accumulated balances + nonces + per-asset holdings to disk in one pass.
    // Yield to the event loop every 50 wallets so HTTP requests aren't starved.
    const allAddrs = new Set([...balances.keys(), ...nonces.keys()]);
    for (const m of ledger.assetBalances.values()) for (const a of m.keys()) allAddrs.add(a);
    let _flushCount = 0;
    for (const addr of allAddrs) {
      const balance = balances.get(addr) ?? 0;
      const nonce   = nonces.get(addr) ?? 0;
      const held    = ledger.getAssetBalances(addr);           // {} when none
      const assets  = Object.keys(held).length ? held : null;  // null clears the map
      // Raw balance/nonce write — never scrypt-unseal a wallet's keys just to persist a
      // balance (there can be thousands of wallet files; loadWallet per wallet freezes
      // the event loop). Only fall back to credit() to create a stub for unseen addresses.
      if (this.walletManager.walletExists(addr)) {
        this.walletManager.setBalanceNonceRaw(addr, balance, nonce, assets);
      } else {
        this.walletManager.credit(addr, balance);
        this.walletManager.setBalanceNonceRaw(addr, balance, nonce, assets);
      }
      if (++_flushCount % 50 === 0) await new Promise(r => setImmediate(r));
    }
    // Zero wallets that earned nothing (so stale balances from old forks are cleared) —
    // including any stale per-asset holdings (assets=null wipes the map).
    let _zeroCount = 0;
    for (const addr of this.walletManager.listWallets()) {
      if (!allAddrs.has(addr)) {
        // Raw zero — no scrypt-unseal. setBalanceNonceRaw skips the write when already 0,
        // so this is a cheap JSON read for the (many) already-zero stale wallet files.
        this.walletManager.setBalanceNonceRaw(addr, 0, null, null);
      }
      if (++_zeroCount % 50 === 0) await new Promise(r => setImmediate(r));
    }

    // Clear dedup sets so gossip/stateTransitions for pre-existing orders
    // are re-applied correctly on the new canonical chain.
    this._appliedP2PIds.clear();
    this._appliedEscrowJobIds.clear();
    this._appliedStateTransitionHeights.clear();

    const audit = ledger.checkSupplyInvariant();
    this._setLastRebuiltHeight(this._chainTipHeight());
    console.log(
      `[DAI-Miner] Balance rebuild complete — ${this.chain.length} blocks, ` +
      `supply ${audit.ok ? 'OK' : 'MISMATCH'} ` +
      `(minted ${audit.totalMinted}, balances ${audit.totalBalances}` +
      `${audit.coinbaseDust ? `, dust ${audit.coinbaseDust}` : ''})`
    );
  }

  async _acceptBlock(block, from, { checkStateRoot = false } = {}) {
    const parent = this.chain[this.chain.length - 1] ?? null;
    if (block.height > 0) {
      const check = validateBlockExtended(block, {
        parent, chainPrefix: this.chain, ledger: this.txLedger, strictTx: true,
      });
      if (!check.valid) {
        console.warn(`[DAI-Miner] Block #${block.height} rejected (${check.reason}) from ${from?.slice(0, 8)}`);
        return false;
      }
      if (checkStateRoot && block.stateRoot) {
        const localRoot = this.walletManager.getStateRoot();
        if (localRoot !== block.stateRoot) {
          console.warn(`[DAI-Miner] Block #${block.height} stateRoot mismatch — rejected`);
          return false;
        }
      }
      for (const result of (block.jobResults || [])) {
        const workCheck = await validateResultWork(result);
        if (!workCheck.isValid) {
          console.warn(`[DAI-Miner] Block #${block.height} invalid job result: ${workCheck.errors?.join('; ')}`);
          return false;
        }
      }
    }
    return this._appendBlock(block, from);
  }


  _getWalletJobContext(requesterAddress, limit = 20) {
    if (!requesterAddress) return { jobs: [], latestSkillMemory: null, chatTurns: [] };
    const localRecords = this.jobResults ? Array.from(this.jobResults.values()) : [];
    return buildWalletJobContext(this.chain, requesterAddress, { limit, localRecords, chatTurnLimit: 8, decryptKey: this._encKeyFor(requesterAddress) });
  }

  _indexJobInSearch(jobOrRecord) {
    if (!this.chatHistorySearch?.enabled) return;
    const job = jobOrRecord?.job || jobOrRecord;
    const rec = jobOrRecord?.job ? jobOrRecord : (this.jobResults?.get(job?.id || job?.jobId));
    if (!job?.id && !job?.jobId) return;
    const merged = {
      jobId: job.id || job.jobId,
      jobType: job.type || job.jobType,
      skillId: job.skillId,
      requesterAddress: job.requesterAddress,
      promptPreview: job.promptPreview || promptPreviewFromJob(job),
      submittedAt: rec?.createdAt || rec?.updatedAt || Date.now(),
      mined: false,
      verdict: rec?.result?.verdict || null,
      profile: rec?.result?.profile || null,
      reasoning: rec?.result?.reasoning || null,
      source: 'local',
    };
    // Owner-local index: decrypt this requester's own sealed chats so they stay
    // searchable on their own node (the public chain index never gets a key).
    const doc = jobToSearchDocument(merged, this._encKeyFor(job.requesterAddress));
    if (doc) void this.chatHistorySearch.indexDocument(doc);
  }

  _indexBlockInSearch(block) {
    if (!this.chatHistorySearch?.enabled || !block) return;
    const localRecords = this.jobResults ? Array.from(this.jobResults.values()) : [];
    const docs = buildAllSearchDocuments([block], localRecords, this._encKeyFor(this.config.wallet));
    for (const doc of docs) void this.chatHistorySearch.indexDocument(doc);
  }

  _appendBlock(block, from) {
    const parent = this.chain[this.chain.length - 1] ?? null;
    if (block.height > 0) {
      const check = validateBlockExtended(block, {
        parent, chainPrefix: this.chain, ledger: this.txLedger, strictTx: true,
      });
      if (!check.valid) {
        console.warn(`[DAI-Miner] Refused to append block #${block.height} (${check.reason}) from ${from?.slice(0, 8)}`);
        return false;
      }
    }

    this._applyBlockState(block);

    // Abort current mining immediately — we need to mine on the new tip
    this._abortMining();

    this.chain.push(block);
    this.txIndex.addBlock(block);
    this._advanceTxLedger(block);
    this.chainStore.saveBlock(block);
    this._indexBlockInSearch(block);
    this.currentDifficulty = getNextDifficulty(this.chain);
    console.log(`[DAI-Miner] Accepted block #${block.height} chainWork=${block.chainWork} txs=${(block.transactions||[]).length} [sig:${block.minerSignature ? '✓' : 'none'}] from ${from?.slice(0,8)}`);

    // Trigger IPFS chain snapshot every 100 blocks (fire-and-forget)
    this.ipfsSync.onBlockAppended(block).catch(() => {});

    // Every 500 blocks, pin brain to IPFS and queue CID for next block's stateTransitions
    if (block.height % 500 === 0) {
      this.ipfsSync._snapBrain().then(cid => {
        if (cid) this.pendingBrainTransitions.push({ type: 'state-snapshot', brainCID: cid, height: block.height });
      }).catch(() => {});
    }
    return true;
  }

  _storeOrphan(block) {
    const key = block.previousHash;
    if (!this.orphanPool.has(key)) this.orphanPool.set(key, []);
    const siblings = this.orphanPool.get(key);
    if (!siblings.find(b => b.getHashSync() === block.getHashSync())) {
      siblings.push(block);
    }
    // Prune orphan pool to avoid unbounded growth
    if (this.orphanPool.size > 200) {
      const oldest = this.orphanPool.keys().next().value;
      this.orphanPool.delete(oldest);
    }
  }

  // After accepting a block, check if any orphan was waiting for it as parent
  _drainOrphans(newTipHash) {
    const waiting = this.orphanPool.get(newTipHash);
    if (!waiting?.length) return;
    this.orphanPool.delete(newTipHash);

    // Sort by work then hash (heaviest / lowest-hash first)
    waiting.sort((a, b) => compareChains(b, a));
    for (const candidate of waiting) {
      const parent = this.chain[this.chain.length - 1];
      if (compareChains(candidate, parent) > 0) {
        this._acceptBlock(candidate, 'orphan-pool').then(ok => {
          if (ok) this._drainOrphans(candidate.getHashSync());
        }).catch(() => {});
        break;
      }
    }
  }

  /**
   * Request missing blocks from bootnodes (production path)
   */
  async requestBlockSync(targetHeight) {
    if (!this.config.bootnodes || this.config.bootnodes.length === 0) {
      console.log(`[DAI-Miner] [Sync] No bootnodes configured. Cannot catch up.`);
      return;
    }

    if (this._syncInProgress) return;
    this._syncInProgress = true;
    this._abortMining();

    try {
      const currentHeight = this.chain[this.chain.length - 1]?.height ?? this.chain.length - 1;

      // `targetHeight` comes from a gossiped block, and gossip crosses chains: a
      // node still on a pre-fork genesis announces its own tip, which has nothing
      // to do with ours. Trusting it made us ask for a range like 125 → 10267
      // every 30s forever. Clamp to what our own bootnodes actually hold — we can
      // only ever sync what they can serve, so a foreign height is meaningless.
      let networkTip = -1;
      for (const bootnode of this.config.bootnodes) {
        try {
          const base = bootnode.endsWith('/') ? bootnode.slice(0, -1) : bootnode;
          const tip = await fetch(`${base}/chain/tip`, { signal: AbortSignal.timeout(8000) })
            .then(r => (r.ok ? r.json() : null)).catch(() => null);
          if (typeof tip?.height === 'number' && tip.height > networkTip) networkTip = tip.height;
        } catch { /* try the next bootnode */ }
      }
      if (networkTip >= 0 && targetHeight > networkTip) {
        console.log(`[DAI-Miner] [Sync] Ignoring announced height ${targetHeight} — no bootnode has it (network tip ${networkTip}); likely a node on another chain.`);
        targetHeight = networkTip;
      }
      if (targetHeight <= currentHeight) return;

      console.log(`[DAI-Miner] [Sync] Requesting blocks ${currentHeight + 1} → ${targetHeight} from bootnodes...`);

      for (const bootnode of this.config.bootnodes) {
        try {
          const url = bootnode.endsWith('/') ? bootnode : bootnode + '/';
          const res = await fetch(`${url}chain/blocks?from=${currentHeight + 1}&to=${targetHeight}`);

          if (!res.ok) continue;

          const blocksData = await res.json();
          const incoming = blocksData.map(b => DAIBlock.fromJSON(b));

          // Check if incoming blocks represent a heavier chain (reorg needed)
          const incomingTip = incoming[incoming.length - 1];
          const ourTip = this.chain[this.chain.length - 1];
          if (incomingTip && compareChains(incomingTip, ourTip) > 0) {
            const reorgDone = await this.reorgTo(incoming);
            if (reorgDone) return;
            // Common ancestor not in the fetched window — fetch enough history to
            // find it (within finality depth) and do a bounded reorg before falling
            // back to a full resync (which finality would reject for a shallow fork).
            const healed = await this._tryBoundedReorg(bootnode, incomingTip.height);
            if (healed) return;
            // Genuinely deep fork — release the lock so syncFromBootnodes can run.
            this._syncInProgress = false;
            this.syncFromBootnodes().catch(() => {});
            return;
          }

          // No reorg needed — append sequential blocks normally
          let added = 0;
          for (const block of incoming) {
            const prev = this.chain[this.chain.length - 1];
            if (block.height === prev.height + 1 && block.previousHash === prev.getHashSync()) {
              const ok = await this._acceptBlock(block, bootnode);
              if (!ok) break;
              added++;
            }
          }

          if (added > 0) {
            console.log(`[DAI-Miner] [Sync] Synced ${added} blocks from ${bootnode}`);
            return;
          }
        } catch (err) {
          console.warn(`[DAI-Miner] [Sync] Failed to fetch from ${bootnode}:`, err.message);
        }
      }

      // Bootnodes unreachable — fall back to IPFS peer directory + peer/chain sync
      console.log('[DAI-Miner] [Sync] Bootnode pull failed — trying IPFS-aware sync');
      this._syncInProgress = false;
      await this.syncFromBootnodes();
    } finally {
      this._syncInProgress = false;
    }
  }

  // ── Peer compute relay ──────────────────────────────────────────────────────

  // Fetch the list of reachable miner peers (from bootnode /peers).
  // Returns array of base URLs like ['http://1.2.3.4:3456', ...]
  async _getComputePeers() {
    const peers = [];
    for (const bootnode of (this.config.bootnodes || [])) {
      try {
        const base = bootnode.endsWith('/') ? bootnode : bootnode + '/';
        const r = await fetch(`${base}peers`, { signal: AbortSignal.timeout(5000) });
        if (!r.ok) continue;
        const { peers: list } = await r.json();
        for (const p of (list || [])) {
          if (!p.host || !p.walletApiPort) continue;
          if (p.signingPublicKey && !Wallet.isAddressBoundToSigningKey(p.wallet, p.signingPublicKey)) continue;
          if (p.host === 'localhost' || p.host === '127.0.0.1') continue;
          peers.push(`http://${p.host}:${p.walletApiPort}`);
        }
        if (peers.length) break;
      } catch { /* bootnode unreachable */ }
    }
    return peers;
  }

  // Aggregate the set of LLM models available across this node + reachable peers.
  // Local models come from Ollama's full tag list; peer models come from their
  // self-reported `/status` (each peer only advertises the one model it's actively
  // running — peers don't expose their full local Ollama catalog to the network).
  // Run a chat completion on the local QVAC backend. `messages` may include a
  // leading system message. Returns the assistant text ('' if none). Throws if
  // QVAC is disabled/unavailable so callers can fall back or surface an error.
  /**
   * Recent user feedback, as a short block appended to the system prompt.
   * Cached briefly so a busy node does not re-read the brain state per request.
   */
  async _feedbackGuidance() {
    const now = Date.now();
    if (this._fbGuidanceAt && now - this._fbGuidanceAt < 60_000) return this._fbGuidanceStr || '';
    let out = '';
    try {
      const b = await getBrain();
      if (b?.recentFeedbackGuidance) out = b.recentFeedbackGuidance(5) || '';
    } catch { /* guidance is best-effort — never block a reply */ }
    this._fbGuidanceStr = out;
    this._fbGuidanceAt  = now;
    return out;
  }

  // `hardTokenCap`, when given, truncates generation mid-stream once that many
  // output tokens are hit — same mechanism the raw (non-cascade) paid-compute
  // path already uses via qvac.chat's own hardTokenCap. Callers with a budget
  // to respect (see _runTaskCascade) pass the REMAINING budget here so a
  // cascade can cut a reply mid-sentence rather than spend past what the
  // requester paid for.
  async _llmChat(messages, { model, timeoutMs = 60_000, hardTokenCap } = {}) {
    const qvac = await getQvacModels();
    if (!qvac || !qvac.ENABLED) throw new Error('Inference backend (QVAC) is unavailable');

    // Past feedback shapes future answers: fold the learned directives into the
    // system message (or prepend one) before the model ever sees the question.
    try {
      const guidance = await this._feedbackGuidance();
      if (guidance) {
        const sysIdx = messages.findIndex(m => m.role === 'system');
        messages = sysIdx >= 0
          ? messages.map((m, i) => i === sysIdx ? { ...m, content: `${m.content}\n\n${guidance}` } : m)
          : [{ role: 'system', content: guidance }, ...messages];
      }
    } catch { /* ignore — never block a reply on guidance */ }

    const reply = await qvac.chat(messages, {
      model: model || this.config.model || 'qwen3-1.7b',
      timeLimit: timeoutMs,
      ...(hardTokenCap != null ? { hardTokenCap } : {}),
    });
    return reply || '';
  }

  /**
   * If the on-disk chain's genesis differs from the pinned network genesis, this
   * is a pre-fork chain — wipe it (keeping wallets/keys) so the new genesis is
   * rebuilt. Gated on being able to actually reproduce EXPECTED_GENESIS_HASH from
   * the configured/bundled snapshot, so a missing snapshot or a rogue peer never
   * triggers a wipe. Runs once: after the reset the genesis matches and it no-ops.
   */
  _migrateChainIfStale() {
    if (!EXPECTED_GENESIS_HASH || !this.chain?.length) return;
    const local = this.chain[0]?.getHashSync?.();
    if (!local || local === EXPECTED_GENESIS_HASH) return; // already on the new chain

    // Safety: only wipe when this build can reproduce the pinned migration
    // genesis from the bundled snapshot. A pre-fork chain/ directory is not
    // replayed. Wallets and keys are kept.
    let target = null;
    try {
      target = createGenesisBlock({ snapshot: defaultMigrationSnapshot(), difficulty: 3 }).genesis.getHashSync();
    } catch { /* fall through */ }
    if (target !== EXPECTED_GENESIS_HASH) {
      console.warn('[DAI-Miner] On-disk genesis is stale but this build cannot reproduce the pinned genesis — ' +
        'not resetting automatically. To join the new chain, wipe ~/.dai-miner/chain.');
      return;
    }

    console.warn(`[DAI-Miner] ⛓ Pre-fork chain is not loaded. Wiping chain state for genesis ${EXPECTED_GENESIS_HASH.slice(0, 12)}… ` +
      `(local was ${local.slice(0, 12)}…). Wallets and keys are preserved.`);
    this._wipeStaleChainState();
    this.chain = []; // → the genesis-creation block rebuilds the new genesis
  }

  /** Remove chain + chain-derived caches under the miner data dir. Never wallets/keys/config/brain. */
  /**
   * Kept so an old caller cannot delete wallets. This fork does not mint a new
   * identity. _migrateChainIfStale replaces a stale chain and keeps keys.
   */
  _hardResetIfGenesisStale() {
    return;
  }

  _wipeStaleChainState() {
    try {
      const chainDir = this.chainStore?.dataDir;
      if (!chainDir) return;
      const base = path.dirname(chainDir);
      const targets = [
        path.join(chainDir, 'chain.ndjson'),
        path.join(chainDir, 'chain.json'),
        path.join(base, 'ipfs_cid_cache.json'),
        path.join(base, 'meilisearch-data'),
        path.join(base, 'rewards'),
        path.join(base, 'p2p'),
        path.join(base, 'data'),
      ];
      for (const t of targets) { try { fs.rmSync(t, { recursive: true, force: true }); } catch { /* best effort */ } }
      console.warn('[DAI-Miner] Old chain state removed (wallets/keys/config kept).');
    } catch (e) {
      console.warn('[DAI-Miner] chain wipe encountered an error:', e.message);
    }
  }

  /**
   * Allowance files live under the brain dir. Created on first use so merely
   * constructing a node does not write the miner home.
   */
  _allowances() {
    if (!this._allowanceStore) {
      this._allowanceStore = new AllowanceStore(path.join(getBrainDataDir(), 'allowances'));
    }
    return this._allowanceStore;
  }

  /** Connect to the MCP servers in config.mcpServers (idempotent). */
  async _initMcp() {
    if (this._mcpInit) return;
    this._mcpInit = true;
    try {
      this.mcp = new McpManager(() => this.config, () => this._allowances());
      await this.mcp.connectAll();
    } catch (e) {
      console.warn('[MCP] init failed:', e.message);
    }
  }

  /**
   * Chat with MCP tool use. Fast path for simple single-tool turns: the
   * address-book picker selects 0–few tools so the 1.7B prompt never sees the
   * whole pack, and the model fills that tool's schema in the JSON loop.
   * Multi-intent / multi-stage planning (city extraction, dependsOn, synthesis)
   * is `_routeMessage` → planCatalogCascade, not this letter-pick path.
   * Chosen tools may run on hashed peers (one mcpId per node when possible).
   */
  async _mcpChat(messages, { model, timeoutMs = 40_000 } = {}) {
    await this._initMcp();
    const allTools = this.mcp?.listTools?.() || [];
    const userText = this._lastUserText(messages);
    const pick = await pickToolsForMessage(userText, {
      cards: this.mcp?.listCards?.() || [],
      tools: allTools,
      sticky: this._mcpSticky,
      retrieveK: this.config.mcpCatalog?.retrieveK || 8,
    });
    let tools;
    if (pick.toolNames.length) {
      tools = allTools.filter(t => pick.toolNames.includes(t.name));
      if (pick.cards[0]?.mcpId) this._mcpSticky = { mcpId: pick.cards[0].mcpId, at: Date.now() };
    } else {
      const overlay = allTools.filter(t => t.source !== 'builtin');
      tools = overlay.length && overlay.length <= 8 ? overlay : [];
    }
    if (!tools.length) return this._llmChat(messages, { model, timeoutMs });

    const mcpIds = [...new Set(tools.map(t => t.server))];
    const peers = this.config.mcpCatalog?.disperse === false ? [] : await this._getComputePeers().catch(() => []);
    const assignment = assignMcpToPeers(mcpIds, peers);

    const toolList = tools.map(t =>
      `- ${t.name}: ${t.description || 'no description'}\n  input schema: ${JSON.stringify(t.inputSchema || {})}`
    ).join('\n');
    const sys = {
      role: 'system',
      content:
        'You can call external tools to fetch information or take actions. Available tools:\n' +
        toolList +
        '\n\nWhen a tool is needed, reply with ONLY a JSON object on a single line: ' +
        '{"tool":"<exact tool name>","arguments":{...}} and nothing else. ' +
        'After you receive the tool result, use it to answer the user in clear Markdown. ' +
        'Cite the tool you used as `via <server id>`. ' +
        'If no tool is needed, answer directly without JSON.',
    };

    const convo = [sys, ...messages];
    for (let round = 0; round < 3; round++) {
      const raw = await this._llmChat(convo, { model, timeoutMs });
      const call = this._parseToolCall(raw);
      if (!call) return presentChatReply(userText, raw);
      convo.push({ role: 'assistant', content: raw });
      let result;
      try {
        result = await this._dispatchMcp(call.tool, call.arguments || {}, assignment);
        console.log(`[MCP] tool "${call.tool}" invoked from chat`);
      } catch (e) {
        result = `Error calling tool "${call.tool}": ${e.message}`;
      }
      const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
      convo.push({
        role: 'user',
        content: `Tool "${call.tool}" returned:\n${resultStr.slice(0, 6000)}\n\nNow answer my original question using this result. Cite via the tool's server id. Do not call another tool unless strictly necessary.`,
      });
    }
    // Ran out of rounds — force a final prose answer.
    const finalText = await this._llmChat(
      [...convo, { role: 'user', content: 'Answer now in prose using what you have. Do not output JSON unless the user asked for it.' }],
      { model, timeoutMs },
    );
    return presentChatReply(userText, finalText);
  }

  _lastUserText(messages) {
    for (let i = (messages || []).length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m?.role !== 'user') continue;
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) return m.content.map(p => p?.text || '').join(' ');
    }
    return '';
  }

  /** Extract a {tool, arguments} call from a model reply, or null if it's prose. */
  _parseToolCall(raw) {
    if (!raw || typeof raw !== 'string') return null;
    // Grab the first {...} block (tolerate code fences / surrounding text).
    const fenced = raw.match(/```(?:json)?\s*(\{[\s\S]*?\})\s*```/);
    const candidate = fenced ? fenced[1] : (raw.match(/\{[\s\S]*\}/) || [])[0];
    if (!candidate) return null;
    let obj;
    try { obj = JSON.parse(candidate); } catch { return null; }
    if (!obj || typeof obj.tool !== 'string') return null;
    return { tool: obj.tool, arguments: obj.arguments || obj.args || {} };
  }

  async _getNetworkModels() {
    const now = Date.now();
    if (this._networkModelsCache && (now - this._networkModelsCache.ts) < 60_000) {
      return this._networkModelsCache.models;
    }

    const byName = new Map(); // name → { name, local, peerCount }

    // 1. Local QVAC catalog (built-in + loaded + registry) — fully usable
    try {
      const qvac = await getQvacModels();
      const list = qvac ? await qvac.listModels() : [];
      for (const m of list) {
        if (!m.name) continue;
        byName.set(m.name, { name: m.name, local: true, peerCount: 0 });
      }
    } catch { /* QVAC unavailable locally */ }

    // 2. Models peers are actively running — discovered via their /status
    try {
      const peers = await this._getComputePeers();
      const results = await Promise.allSettled(peers.slice(0, 25).map(base =>
        fetch(`${base}/status`, { signal: AbortSignal.timeout(4000) }).then(r => r.ok ? r.json() : null)
      ));
      for (const r of results) {
        const model = r.status === 'fulfilled' ? r.value?.model : null;
        if (!model) continue;
        const entry = byName.get(model) || { name: model, local: false, peerCount: 0 };
        entry.peerCount += 1;
        byName.set(model, entry);
      }
    } catch { /* peer discovery unavailable */ }

    const models = [...byName.values()].sort((a, b) =>
      (b.local - a.local) || (b.peerCount - a.peerCount) || a.name.localeCompare(b.name)
    );
    this._networkModelsCache = { ts: now, models };
    return models;
  }

  // Relay a job to all known peer miners (non-blocking best-effort).
  // Peers receiving it will compute and store the result under the same jobId.
  async _relayJobToPeers(job) {
    try {
      const peers = await this._getComputePeers();
      const relayPayload = {
        jobId: job.id,
        maxBudget: job.maxBudget,
        requesterAddress: job.requesterAddress,
        type: job.type,
      };
      const relayProof = this.identityWallet?.sign
        ? this.identityWallet.sign(JSON.stringify(relayPayload))
        : null;
      const relaySigner = this.identityWallet?.signingPublicKey || null;
      const jobJson = JSON.stringify({
        ...job,
        _relayed: true,
        _relayPayload: relayPayload,
        _relayProof: relayProof,
        _relaySigner: relaySigner,
      });
      await Promise.allSettled(peers.map(base =>
        fetch(`${base}/job`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: jobJson,
          signal: AbortSignal.timeout(8000),
        }).catch(() => {})
      ));
    } catch { /* ignore — best effort */ }
  }

  // Poll peer miners for a job result (used when local compute is unavailable).
  async _fetchJobResultFromPeers(jobId) {
    // 1) Direct dial reachable peers (fast path when both ends are routable).
    try {
      const peers = await this._getComputePeers();
      for (const base of peers) {
        try {
          const r = await fetch(`${base}/job/${jobId}/result`, { signal: AbortSignal.timeout(6000) });
          if (r.status === 200) {
            const data = await r.json();
            if (data.verdict || data.profile) return data;
          }
        } catch { /* try next peer */ }
      }
    } catch { /* ignore */ }

    // 2) Job-board fallback via the bootnode. This is the ONLY path that works
    //    when the compute node is behind NAT (reachable:false): the worker POSTs
    //    its result to /jobboard/result and the submitter pulls it here. Without
    //    this, a NAT→NAT job computes fine but the requester only ever sees
    //    "not ready yet" because a direct dial can never land.
    try {
      for (const bootnode of (this.config.bootnodes || [])) {
        try {
          const base = bootnode.endsWith('/') ? bootnode.slice(0, -1) : bootnode;
          const r = await fetch(`${base}/jobboard/status?jobId=${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(6000) });
          if (!r.ok) continue;
          const s = await r.json();
          if (s && s.status === 'done' && s.result && (s.result.verdict || s.result.profile)) {
            return s.result;
          }
        } catch { /* try next bootnode */ }
      }
    } catch { /* ignore */ }
    return null;
  }

  // Shared by every "relay to the one peer that actually has X" path
  // (_relayToPeerChat's model match, _relayToPeerForDataset, and
  // _relayToPeerForEmbedding's capability match): fetch every known compute
  // peer's self-reported /status once, keep only the ones whose status
  // satisfies `predicate`. A peer whose /status fetch fails or times out is
  // silently dropped, not retried — the caller just has fewer candidates.
  async _peersWithStatus(predicate) {
    const peers = await this._getComputePeers();
    if (!peers.length) return [];
    const results = await Promise.allSettled(peers.map(base =>
      fetch(`${base}/status`, { signal: AbortSignal.timeout(4000) }).then(r => r.ok ? r.json() : null)
    ));
    return peers.filter((_, i) => results[i].status === 'fulfilled' && predicate(results[i].value));
  }

  // Send a chat message to the best available peer and return the reply text.
  async _relayToPeerChat(message, history = [], requiredModel = null) {
    try {
      let peers = requiredModel
        ? await this._peersWithStatus(s => s?.model === requiredModel)
        : await this._getComputePeers();
      if (requiredModel && !peers.length) return null;

      for (const base of peers) {
        try {
          const body = requiredModel ? { message, history, model: requiredModel } : { message, history };
          const r = await fetch(`${base}/chat/ask`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(45000),
          });
          if (r.ok) {
            const data = await r.json();
            if (data.message) return data.message;
          }
        } catch { /* try next peer */ }
      }
    } catch { /* ignore */ }
    return null;
  }

  // Sibling of _relayToPeerChat, filtered by installedHfDatasets instead of model.
  // No raw dataset bytes move here — just the question and the peer's answer.
  async _relayToPeerForDataset(message, history = [], datasetId, query = null) {
    try {
      // A file dataset answers { filters, columns, limit }. Rows come back.
      // The raw file stays on the seeder unless sensitivity is public.
      if (query && typeof query === 'object') {
        const peers = await this._peersWithStatus(s =>
          (s?.servedDatasets || []).some(d => d.id === datasetId && d.sensitivity !== 'local')
        );
        for (const base of peers) {
          try {
            const r = await fetch(`${base}/api/datasets/${encodeURIComponent(datasetId)}/query`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                filters: query.filters || {},
                columns: query.columns,
                limit: query.limit,
                query: query.query || message || '',
              }),
              signal: AbortSignal.timeout(15000),
            });
            if (!r.ok) continue;
            const data = await r.json();
            if (Array.isArray(data.rows)) return data;
          } catch { /* try the next peer */ }
        }
        return null;
      }
      const peers = await this._peersWithStatus(s => s?.installedHfDatasets?.includes(datasetId));
      if (!peers.length) return null;

      for (const base of peers) {
        try {
          const r = await fetch(`${base}/chat/ask`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ message, history, datasetId }),
            signal: AbortSignal.timeout(45000),
          });
          if (r.ok) {
            const data = await r.json();
            if (data.message) return data.message;
          }
        } catch { /* try next peer */ }
      }
    } catch { /* ignore */ }
    return null;
  }

  _verifyProgramOp(signed, bytes) {
    const reason = Wallet.authorizeSignature(
      signed.signingPublicKey,
      bytes,
      signed.signature,
      signed.mldsaPublicKey,
      signed.mldsaSignature,
      signed.mldsaPublicKey,
    );
    return reason ? { ok: false, error: reason } : { ok: true };
  }

  _programStateLog(programId, roomId) {
    const root = getBrainDataDir();
    const record = root ? getProgram(root, programId) : null;
    const schema = record?.state?.name;
    if (schema !== 'chess' && schema !== 'document') return null;
    const file = roomFile(root, programId, roomId);
    if (!file) return null;
    if (!this._programLogs) this._programLogs = new Map();
    let log = this._programLogs.get(file);
    if (!log) {
      log = openStateLog(file, {
        verify: (signed, bytes) => this._verifyProgramOp(signed, bytes),
        deriveAddress: (pub) => Wallet.deriveAddressFromSigningKey(pub),
        schema,
      });
      log.ensureRoom({ programId, roomId, host: this.config?.wallet || 'local', schema });
      this._programLogs.set(file, log);
    }
    return log;
  }

  _unityMcpIds() {
    const ids = [];
    try {
      const conns = this.mcp?.connections;
      if (conns && typeof conns.keys === 'function') ids.push(...conns.keys());
    } catch { /* no mcp client yet */ }
    try {
      const raw = this.config?.mcpServers;
      if (raw && typeof raw === 'object') ids.push(...Object.keys(raw));
    } catch { /* config has no mcp map */ }
    return ids;
  }

  _launchStoredProgram(task = {}) {
    const root = getBrainDataDir();
    const record = task?.programId && root ? getProgram(root, task.programId) : null;
    if (!record) return { ok: false, error: 'program not found' };
    return launchProgram({
      record,
      unityMcp: this._unityMcpIds(),
      mode: task.mode || 'open',
      channel: task.channel || task.channelId || null,
      getAllowances: () => {
        try { return this._allowances()?.list?.() || []; }
        catch { return []; }
      },
      spawn: ({ id }) => { this._spawnProgramFile(id); },
      fetchArtifact: (rec) => { this._fetchProgramArtifact(rec).catch(() => {}); },
    });
  }

  _spawnProgramFile(id) {
    const root = getBrainDataDir();
    const file = id && root ? artifactPath(root, id) : '';
    if (!file || !fs.existsSync(file)) return;
    try { fs.chmodSync(file, 0o755); } catch { /* already executable, or the mode cannot change */ }
    import('node:child_process').then(({ spawn }) => {
      const child = spawn(file, [], { detached: true, stdio: 'ignore' });
      child.unref();
    }).catch(() => {});
  }

  async _fetchProgramArtifact(record) {
    const root = getBrainDataDir();
    if (!root || !record?.id || readArtifact(root, record.id)) return;
    let peers = [];
    try { peers = await this._getComputePeers(); } catch { peers = []; }
    for (const base of peers) {
      try {
        const r = await fetch(`${base}/api/programs/${encodeURIComponent(record.id)}/artifact`, {
          signal: AbortSignal.timeout(8000),
        });
        if (!r.ok) continue;
        saveArtifact(root, record.id, Buffer.from(await r.arrayBuffer()));
        return;
      } catch { /* the next peer, or no artifact yet */ }
    }
  }

  /**
   * Read a file-picker dataset on this node. When the id is not stored here,
   * ask a peer that serves it. A Hugging Face id returns notLocal so the
   * caller can keep the catalog path.
   */
  async _queryLocalDataset(datasetId, opts = {}) {
    const root = getBrainDataDir();
    let local = { notLocal: true };
    try {
      if (root) local = await queryDataset(root, datasetId, { ...opts, local: true });
    } catch (err) {
      if (err.status === 403) throw err;
      local = { notLocal: true };
    }
    if (!local?.notLocal) return local;
    const peer = await this._relayToPeerForDataset(opts.query || '', [], datasetId, {
      filters: opts.filters || {},
      columns: opts.columns,
      limit: opts.limit,
      query: opts.query || '',
    });
    if (peer?.rows) {
      return {
        notLocal: false,
        enabled: true,
        fromPeer: true,
        id: datasetId,
        rows: peer.rows,
        slice: JSON.stringify(peer.rows).slice(0, 6000),
      };
    }
    return { notLocal: true };
  }

  // Sibling of _relayToPeerForDataset, filtered by enabledSkillIds instead of
  // installedHfDatasets: used when computeAndSubmitJob gets a 'skill' job for
  // a skill THIS node doesn't have enabled, instead of just dropping it.
  // Posts the job to a peer that self-reports the skill enabled, then polls
  // that peer's own /job/:id/result — same POST-then-poll shape
  // _dispatchCascadeTask already uses for gossip fan-out, but targeted at a
  // known-capable peer instead of broadcasting and hoping. The peer runs and
  // settles the job entirely on its own side (own fee/reward pipeline); this
  // node only relays the finished result back to whoever is polling it here.
  async _relayToPeerForSkill(job) {
    try {
      const peers = await this._peersWithStatus(s => s?.enabledSkillIds?.includes(job.skillId));
      if (!peers.length) return null;

      // Same signed-relay-proof shape as _relayJobToPeers: 'skill' is a
      // FEE_REQUIRED_JOB_TYPES type, so without this the receiving peer's
      // /job handler finds trustedRelay === false and demands a fresh
      // paymentTx signed for ITS OWN wallet — which the original requester
      // never produced (their payment was for THIS node's wallet) — and
      // rejects every relay attempt with 402/403. The proof tells the peer
      // the fee was already verified/escrowed upstream, by a node it already
      // recognizes as a peer (matched by remote IP, not by this payload).
      const relayPayload = { jobId: job.id, maxBudget: job.maxBudget, requesterAddress: job.requesterAddress, type: job.type };
      const relayProof = this.identityWallet?.sign ? this.identityWallet.sign(JSON.stringify(relayPayload)) : null;
      const relaySigner = this.identityWallet?.signingPublicKey || null;

      for (const base of peers) {
        try {
          const posted = await fetch(`${base}/job`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...job, _relayed: true, _relayPayload: relayPayload, _relayProof: relayProof, _relaySigner: relaySigner }),
            signal: AbortSignal.timeout(8000),
          });
          if (!posted.ok) continue;

          const deadline = Date.now() + RELAY_SKILL_TIMEOUT_MS;
          while (Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 800));
            try {
              const rr = await fetch(`${base}/job/${job.id}/result`, { signal: AbortSignal.timeout(6000) });
              if (rr.status === 200) {
                const data = await rr.json();
                if (data.verdict) return data;
              }
            } catch { /* keep polling until deadline */ }
          }
        } catch { /* try next peer */ }
      }
    } catch { /* ignore */ }
    return null;
  }

  // Capability-matched sibling of _relayToPeerChat/_relayToPeerForDataset: used
  // when THIS node's own embedding model isn't installed, so a caller isn't
  // stuck waiting on a multi-GB on-demand download. Only peers self-reporting
  // 'llamacpp-embedding' in their /status capabilities are considered (and, if
  // `model` is given, only ones that specifically have that model). Hits
  // /embed/ask — the unauthenticated peer-to-peer sibling of the public
  // /openai/v1/embeddings endpoint, same relationship /chat/ask already has to
  // /openai/v1/chat/completions (free between known compute peers; billing only
  // applies at the public edge). Returns an array of embedding vectors aligned
  // with `texts`, or null if no peer had the capability or every call failed.
  async _relayToPeerForEmbedding(texts, { model = null } = {}) {
    try {
      const peers = await this._peersWithStatus(s =>
        s?.capabilities?.includes('llamacpp-embedding') && (!model || s?.capabilityModels?.includes(model))
      );
      if (!peers.length) return null;

      for (const base of peers) {
        try {
          const r = await fetch(`${base}/embed/ask`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ texts, model }),
            signal: AbortSignal.timeout(45000),
          });
          if (r.ok) {
            const data = await r.json();
            if (Array.isArray(data.embeddings) && data.embeddings.length === texts.length) return data.embeddings;
          }
        } catch { /* try next peer */ }
      }
    } catch { /* ignore */ }
    return null;
  }

  // Pull any pending transactions from bootnodes that this node missed via gossip
  // (e.g. submitted while this node was down). Called once before each block proposal
  // so that every tx eventually gets included even without a live gossip connection.
  async _syncMempoolFromBootnodes() {
    if (!this.config.bootnodes?.length) return;
    for (const bootnode of this.config.bootnodes) {
      try {
        const base = bootnode.endsWith('/') ? bootnode : bootnode + '/';
        const res = await fetch(`${base}api/tx/pending`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) continue;
        const { txs } = await res.json();
        if (!Array.isArray(txs)) continue;
        for (const txData of txs) {
          try {
            const tx = DAITransaction.fromJSON(txData);
            this.txMempool.submit(tx); // silently ignores duplicates / invalid nonce / insufficient balance
          } catch { /* malformed */ }
        }
        return; // one bootnode is enough
      } catch { /* bootnode unreachable */ }
    }
  }

  /**
   * Credit this node for any worker rewards it earned in a received/synced block.
   * The proposer reward is only claimed by the node that actually produced the block.
   */
  processIncomingBlockRewards(block) {
    if (!block || !block.coinbaseReward || !this.config.wallet) return;

    const coinbase = block.coinbaseReward;

    if (!Array.isArray(coinbase.workerRewards)) return;

    coinbase.workerRewards.forEach(worker => {
      if (worker.workerId !== this.config.wallet) return;

      const claimKey = RewardClaimStore.makeClaimKey(block.height, worker.workProofHash);

      // Only credit if we haven't claimed this reward before (prevents double-crediting on re-sync)
      if (!this.rewardClaimStore.claimIfNotAlready(claimKey)) {
        return;
      }

      this.walletManager.credit(this.config.wallet, worker.amount);
      this.balanceJournal.record(block.height, this.config.wallet, worker.amount, 0, claimKey);

      console.log(
        `[DAI-Miner] Credited ${(worker.amount / DAI_DECIMALS).toFixed(4)} DAI (worker) from block #${block.height} to ${this.config.wallet}`
      );
    });
  }

  /**
   * Reorganize to a different chain segment.
   *
   * Steps:
   *   1. Find common ancestor between current chain and newBlocks
   *   2. Roll back balance journal to common ancestor height
   *   3. Re-credit reward claims from rolled-back blocks (mark unclaimed)
   *   4. Replace chain from common ancestor with newBlocks
   *   5. Apply each new block
   *
   * Called when a sync reveals a heavier chain branch.
   */

  /**
   * Heal a fork against a heavier peer by finding the TRUE common ancestor within
   * finality depth and doing a bounded reorg — instead of escalating a few-block
   * fork to a full genesis wipe (which the finality rule then rejects, stranding
   * the node). Fetches [min(localTip,peerTip)-FINALITY_DEPTH … peerTip] from the
   * peer, walks down to the highest matching block, and reorgs from there. Returns
   * true if the fork was healed. If no common ancestor exists within finality
   * depth, the fork is genuinely deeper than finality and we do NOT wipe.
   */
  /**
   * Normalise a sync source to a single read function. Callers may hold either a
   * transport-agnostic candidate (HTTP or swarm) or a bare bootnode URL string.
   */
  _peerGetter(peerOrBase) {
    if (peerOrBase && typeof peerOrBase.get === 'function') return peerOrBase.get;
    const base = String(peerOrBase).replace(/\/$/, '');
    return (path, timeoutMs = 30000) =>
      fetch(`${base}${path}`, { signal: AbortSignal.timeout(timeoutMs) })
        .then(r => (r.ok ? r.json() : null))
        .catch(() => null);
  }

  async _tryBoundedReorg(peerBase, peerTipHeight) {
    const localTip = this.chain[this.chain.length - 1]?.height ?? -1;
    if (localTip < 0 || peerTipHeight < 0) return false;
    const from = Math.max(0, Math.min(localTip, peerTipHeight) - FINALITY_DEPTH);

    let peerBlocks;
    try {
      const raw = await this._peerGetter(peerBase)(
        `/chain/blocks?from=${from}&to=${peerTipHeight}`, 60000);
      if (!Array.isArray(raw) || !raw.length) return false;
      peerBlocks = raw.map(b => (DAIBlock.fromJSON ? DAIBlock.fromJSON(b) : new DAIBlock(b)));
    } catch { return false; }

    const peerByHeight = new Map(peerBlocks.map(b => [b.height, b]));
    const localByHeight = new Map(this.chain.map(b => [b.height, b]));
    let commonHeight = -1;
    for (let h = Math.min(localTip, peerTipHeight); h >= from; h--) {
      const lb = localByHeight.get(h), pb = peerByHeight.get(h);
      if (!lb || !pb) continue;
      const lh = lb.blockHash || lb.getHashSync();
      const ph = pb.blockHash || pb.getHashSync();
      if (lh === ph) { commonHeight = h; break; }
    }
    if (commonHeight < 0) {
      console.warn(`[DAI-Miner] [Sync] No common ancestor within ${FINALITY_DEPTH} blocks of #${localTip} — fork deeper than finality; not wiping.`);
      return false;
    }

    const newBranch = peerBlocks.filter(b => b.height > commonHeight).sort((a, b) => a.height - b.height);
    if (!newBranch.length) return false;
    console.log(`[DAI-Miner] [Sync] Bounded reorg: common ancestor #${commonHeight}, applying ${newBranch.length} peer block(s) → #${peerTipHeight}`);
    return await this.reorgTo(newBranch);
  }

  async reorgTo(newBlocks) {
    if (!newBlocks?.length) return;

    // Find common ancestor
    const newHashes = new Set(newBlocks.map(b => b.previousHash));
    let commonHeight = -1;
    for (let i = this.chain.length - 1; i >= 0; i--) {
      if (newHashes.has(this.chain[i].getHashSync())) {
        commonHeight = i;
        break;
      }
    }
    if (commonHeight < 0) {
      console.warn('[DAI-Miner] Reorg: no common ancestor in fetched segment — triggering full resync');
      return false;
    }

    // ── Finality gate ────────────────────────────────────────────────────────
    // Refuse to rewrite history buried deeper than FINALITY_DEPTH below our tip,
    // and refuse any branch that contradicts a verified bootnode checkpoint. This
    // is what makes deep double-spends impossible regardless of attacker hashrate.
    // Checked BEFORE the splice so a rejected reorg leaves the chain untouched.
    const localTipHeight = this.chain[this.chain.length - 1]?.height ?? (this.chain.length - 1);
    const forkHeight = this.chain[commonHeight]?.height ?? commonHeight;
    const fin = evaluateReorg({
      localTipHeight, forkHeight,
      finalityDepth: FINALITY_DEPTH,
      allowDeep: this._allowDeepReorg,
    });
    if (!fin.allowed) {
      console.warn(`[DAI-Miner] ⛔ Reorg REJECTED by finality rule: ${fin.reason}. ` +
        `Set DAI_ALLOW_DEEP_REORG=1 to override (recovery only).`);
      return false;
    }
    if (this.finalizedCheckpoint &&
        !chainHonorsCheckpoint(newBlocks, this.finalizedCheckpoint, b => b.getHashSync())) {
      console.warn(`[DAI-Miner] ⛔ Reorg REJECTED: branch conflicts with finalized ` +
        `checkpoint #${this.finalizedCheckpoint.height} (${this.finalizedCheckpoint.hash.slice(0, 12)}…)`);
      return false;
    }

    const rolledBack = this.chain.splice(commonHeight + 1);
    console.log(`[DAI-Miner] Reorg: rolling back ${rolledBack.length} blocks to height ${commonHeight}`);
    this._replayReputation();

    // A pin learned only on the losing branch must not reject the winning one.
    // Balances and nonces stay as they were until the canonical replay below;
    // only the key map is rolled back to the ancestor, which is now this.chain.
    if (rolledBack.length > 0 && this.txLedger) {
      const ancestor = await replayChainLedgerAsync(this.chain, { applyP2P: true });
      this.txLedger.mldsaKeys = ancestor.mldsaKeys;
      this.walletManager?.setMldsaPins(ancestor.mldsaKeys);
    }

    // Undo balance changes for rolled-back blocks
    const undone = this.balanceJournal.rollbackTo(commonHeight);

    // Clear mempool nonce tracking so senders whose txs were in rolled-back
    // blocks can resubmit with the correct (reverted) nonces.
    this.txMempool.accountPendingNonce.clear();
    if (this.txMempool.pendingOut) this.txMempool.pendingOut.clear();
    console.log(`[DAI-Miner] Reorg: reversed ${undone} journal entries`);

    // Unclaim reward claims so they can be re-earned on the new chain
    for (const block of rolledBack) {
      const coinbase = block.coinbaseReward;
      if (!coinbase?.workerRewards) continue;
      for (const w of coinbase.workerRewards) {
        if (w.workerId === this.config.wallet) {
          const key = RewardClaimStore.makeClaimKey(block.height, w.workProofHash);
          this.rewardClaimStore.unclaim(key);
        }
      }
    }

    // Apply the new branch blocks
    for (const block of newBlocks) {
      const ok = await this._acceptBlock(block, 'reorg');
      if (!ok) {
        console.warn(`[DAI-Miner] Reorg aborted at block #${block.height}`);
        return false;
      }
    }

    // Reconcile wallet balances + the in-memory ledger with the canonical chain.
    // Journal-based incremental rollback can leave per-wallet files diverged from
    // the canonical chain — e.g. a transfer credited on the losing branch whose
    // recipient credit is not re-applied identically on the winning branch, which
    // silently loses the recipient's funds until the next full rebuild.
    //
    // Only needed when blocks were actually rolled back: with an empty rollback
    // the new branch simply extends the tip and _acceptBlock already applied it
    // incrementally to the ledger + wallet files. And the replay is done with the
    // ASYNC variant (yields every 2000 blocks) so a burst of reorgs can't pin the
    // event loop and starve the node's HTTP API.
    let touchedCount = 0;
    if (rolledBack.length > 0) {
      const touched = new Set();
      for (const block of [...rolledBack, ...newBlocks]) {
        for (const tx of (block.transactions || [])) {
          if (tx.from) touched.add(tx.from);
          if (tx.to) touched.add(tx.to);
        }
        if (block.minerWallet) touched.add(block.minerWallet);
        for (const w of (block.coinbaseReward?.workerRewards || [])) {
          if (w.workerId) touched.add(w.workerId);
        }
      }
      touchedCount = touched.size;
      const canonical = await replayChainLedgerAsync(this.chain, { applyP2P: true });
      this.txLedger = canonical;
      this.txMempool.setSpentTxHashes(canonical.spentTxHashes);
      this.walletManager?.setMldsaPins(canonical.mldsaKeys);
      for (const addr of touched) {
        const bal = canonical.getBalance(addr);
        const non = canonical.getNonce(addr);
        let w = this.walletManager.loadWallet(addr)
          || new Wallet({ address: addr, privateKey: null, publicKey: null, createdAt: Date.now() });
        w.balance = bal;
        w.nonce   = non;
        this.walletManager.saveWallet(w);
      }

      // Re-inject transactions from rolled-back blocks that the winning branch did
      // not include, so they get re-mined instead of being silently dropped.
      const reappliedHashes = new Set();
      for (const block of newBlocks) {
        for (const tx of (block.transactions || [])) reappliedHashes.add(tx.txHash);
      }
      for (const block of rolledBack) {
        for (const txData of (block.transactions || [])) {
          if (reappliedHashes.has(txData.txHash) || canonical.spentTxHashes.has(txData.txHash)) continue;
          this.txMempool.submit(txData); // re-validates; silently ignored if now invalid
        }
      }
    }

    this.chainStore.saveChain(this.chain);
    console.log(`[DAI-Miner] Reorg complete. New tip: #${this.chain[this.chain.length - 1].height} (rolled back ${rolledBack.length}, reconciled ${touchedCount} wallet(s))`);
    return true;
  }

  startJobListener() {
    console.log('[DAI-Miner] Listening for jobs...');

    this.onNewJob = (rawJob) => {
      // Skip if we already know this job in any status (prevents duplicate runs when
      // our own gossip echoes back through bootnodes — the local /job POST handler
      // already recorded + escrowed + enqueued it directly before this echo arrives,
      // so re-processing here is always redundant, not just for done/computing).
      const existing = this.jobResults?.get(rawJob.id);
      if (existing) return;

      // Skill/compute gossip without a payment proof is free GPU. An identity
      // scan is compute. Origin already escrowed; peers still require the signed
      // proof so a random envelope cannot enqueue paid work.
      let prepared;
      try {
        prepared = prepareJob(rawJob);
      } catch (e) {
        if (e instanceof BadIdentityJob || e?.code === 'BAD_IDENTITY_JOB') {
          console.warn(`[DAI-Miner] Ignoring gossip identity job ${rawJob?.id}: ${e.message}`);
          return;
        }
        throw e;
      }
      if (FEE_REQUIRED_JOB_TYPES.has(prepared?.type) && !prepared.paymentTx?.signature) {
        console.warn(`[DAI-Miner] Ignoring gossip ${prepared.type} job ${prepared.id}: no payment proof`);
        return;
      }

      const job = this.jobQueue.addJob(prepared);
      this._recordJob(job); // make status/result queryable even for network-originated jobs

      const minerInfo = {
        currentLoad: this._activeJobIds.size > 0 ? 1.0 : 0.0,
        reputation: this.reputation,
      };

      const score = this.jobQueue.scoreJobForMiner(job, minerInfo);

      if (score > 0 && this.config.computeEnabled) {
        console.log(`[DAI-Miner] New job ${job.id} (${job.type}) → score: ${score}`);
        this._enqueueJob(job);
      } else {
        const reason = score === 0 ? 'no fee' : 'compute disabled';
        console.log(`[DAI-Miner] Ignoring job ${job.id} (${reason})`);
        this._updateJob(job.id, { status: 'ignored', error: reason });
      }
    };

    this.gossip.subscribe('new-job', this.onNewJob);
  }

  _enqueueJob(job) {
    // A job can arrive more than once — announced locally and again over gossip.
    // The queue was deduped but the active slot was not, so the second arrival
    // queued the job behind itself: "queued (slot busy with <its own id>)". The
    // drain guards usually caught it afterwards, but only once the result was
    // marked done, so it could still burn a slot or re-run the work.
    if (this._activeJobIds.has(job.id)) return;

    const cap = this._localSlotCap();
    if (this._activeJobIds.size >= cap) {
      if (!this._pendingJobQueue.some(j => j.id === job.id)) {
        this._pendingJobQueue.push(job);
        this._pendingJobQueue.sort((a, b) =>
          ((b.maxBudget || 0) - (a.maxBudget || 0)) || ((b.fee || 0) - (a.fee || 0))
        );
        console.log(`[DAI-Miner] Job ${job.id} queued (${this._activeJobIds.size}/${cap} slots busy, queue depth: ${this._pendingJobQueue.length})`);
      }
    } else if (!this._startJob(job)) {
      this._drainJobQueue();
    }
  }

  _reputationScore(address, height = null) {
    if (!this._reputation) this._reputation = replayReputation(this.chain || []);
    const h = height == null ? Math.max(0, this._chainTipHeight()) : height;
    return this._reputation.scoreAt(address, h);
  }

  _replayReputation() {
    this._reputation = replayReputation(this.chain || []);
    this._reputationAppliedHeights = new Set((this.chain || []).map(b => b.height));
    feedbackStore.rebuild(this._reputation);
    for (const t of this.pendingBrainTransitions || []) {
      if (t?.type === 'job-feedback' && verifyFeedbackSignature(t).ok) feedbackStore.apply(t);
    }
    this._saveQualityState();
  }

  _applyBlockReputation(block) {
    if (!block || typeof block.height !== 'number') return;
    if (!this._reputation) this._reputation = new ReputationView();
    if (!this._reputationAppliedHeights) this._reputationAppliedHeights = new Set();
    if (this._reputationAppliedHeights.has(block.height)) return;
    applyBlockReputation(this._reputation, block);
    this._reputationAppliedHeights.add(block.height);
    for (const t of block.stateTransitions || []) {
      if (t?.type === 'job-feedback' && !feedbackStore.getByJob(t.jobId)) feedbackStore.apply(t);
    }
  }

  _feedbackTarget(jobId) {
    return resolveFeedbackMiner({
      worker: this._workerForJob(jobId),
      hasJobRecord: !!this._getJobRecord(jobId),
      localMiner: this.config?.wallet || this.config?.daiWallet || null,
    });
  }

  _workerForJob(jobId) {
    if (!jobId) return null;
    const rec = this._getJobRecord(jobId);
    const local = rec?.result?.minerWallet || rec?.resultMiner || null;
    if (local) return local;
    const known = this._reputation?.workerOf(jobId);
    if (known) return known;
    for (const block of this.chain || []) {
      for (const r of block.jobResults || []) {
        if (r?.requestId === jobId && r.minerWallet) return r.minerWallet;
      }
    }
    for (const r of this.pendingValidResults || []) {
      if (r?.requestId === jobId && r.minerWallet) return r.minerWallet;
    }
    return null;
  }

  _feedbackAlreadyQueued(jobId) {
    if (!jobId) return false;
    if (feedbackStore.getByJob(jobId)) return true;
    if (this._reputation?.hasRating(jobId)) return true;
    return (this.pendingBrainTransitions || []).some(t => t?.type === 'job-feedback' && t.jobId === jobId);
  }

  // Hardware parallel, or 1 when this node has no settled job or a score below 100.
  _localSlotCap() {
    const parallel = parseInt(this.hardwareRow?.parallel, 10) || 1;
    return slotCapFor(
      this.config.wallet,
      parallel,
      this._workerHasSettledJob(this.config.wallet),
      (addr) => this._reputationScore(addr),
    );
  }

  _workerHasSettledJob(address) {
    if (!address) return false;
    const hit = (t) => t && t.type === 'job-settled' && t.minerAddress === address;
    for (const t of this.pendingBrainTransitions || []) if (hit(t)) return true;
    for (const block of this.chain || []) {
      for (const t of block?.stateTransitions || []) if (hit(t)) return true;
    }
    return false;
  }

  // A fee-gated job with a budget races like job-board.js's paid auction (RACE_FULL),
  // not like a free 'verdict' job shared cooperatively — see job-board.js:57-59.
  _isPaidRaceJob(job) { return FEE_REQUIRED_JOB_TYPES.has(job?.type) && (job?.maxBudget || 0) > 0; }

  // Record a (jobId, claimant) race slot, ours or a peer's, from a 'job-claim-intent'
  // envelope. Mirrors job-board.js's `racers: Map<worker, claimedAt>` per job.
  _recordClaim(jobId, claimant, ts = Date.now()) {
    if (!jobId || !claimant) return;
    let m = this._liveClaims.get(jobId);
    if (!m) { m = new Map(); this._liveClaims.set(jobId, m); }
    m.set(claimant, ts);
    this._sweepLiveClaims(ts);
  }

  // Most jobs get an explicit delete() on done (job-claimed/job-result above). This
  // only catches orphans — a claim-intent for a job this node never otherwise hears
  // resolved — so entries don't accumulate for the life of the process. Throttled to
  // once per lease window since it's an O(jobs) scan.
  _sweepLiveClaims(now) {
    if (this._liveClaims.size === 0) return;
    if (this._lastClaimSweep && now - this._lastClaimSweep < CLAIM_LEASE_MS) return;
    this._lastClaimSweep = now;
    const staleAfter = CLAIM_LEASE_MS * 10;
    for (const [jobId, m] of this._liveClaims) {
      let newest = 0;
      for (const at of m.values()) if (at > newest) newest = at;
      if (now - newest > staleAfter) this._liveClaims.delete(jobId);
    }
  }

  // Count claims not yet past CLAIM_LEASE_MS — a crashed/slow racer's slot ages out
  // and frees up for someone else, exactly as job-board.js's `_liveRacers` does.
  _liveClaimCount(jobId, now = Date.now()) {
    const m = this._liveClaims.get(jobId);
    if (!m) return 0;
    let n = 0;
    for (const at of m.values()) if (now - at <= CLAIM_LEASE_MS) n++;
    return n;
  }

  // Returns true if the job was actually started. False means the caller should try
  // the next pending job instead of going idle (race-full is not "no work available").
  _startJob(job) {
    let startDelayMs = 0;
    if (this._isPaidRaceJob(job)) {
      const now = Date.now();
      const liveCount = this._liveClaimCount(job.id, now);
      const already = this._liveClaims.get(job.id)?.has(this.config.wallet);
      if (!already && liveCount >= RACE_REPLICAS) {
        console.log(`[DAI-Miner] Skipping ${job.id} — race full (${liveCount}/${RACE_REPLICAS} claimed via gossip)`);
        this._updateJob(job.id, { status: 'ignored', error: 'RACE_FULL' });
        return false;
      }
      const cap = this._localSlotCap();
      if (!already && this._inflightClaimsFor(this.config.wallet, now) >= cap) {
        console.log(`[DAI-Miner] Skipping ${job.id} — worker busy (${this._inflightClaimsFor(this.config.wallet, now)}/${cap})`);
        this._updateJob(job.id, { status: 'ignored', error: 'WORKER_BUSY' });
        return false;
      }
      // Claim before computing, not after — lets peers (reachable over the fast
      // Hyperswarm path) learn about this slot before they'd otherwise burn GPU
      // starting the same job. Record locally too: don't wait on a gossip self-echo.
      this._recordClaim(job.id, this.config.wallet, now);
      this.gossip.publish('job-claim-intent', { jobId: job.id, claimant: this.config.wallet, ts: now }).catch(() => {});
      // Best-effort de-thundering: the more racers we already knew about at claim
      // time, the longer we wait before actually spending compute, giving slightly
      // slower claim-intents more time to arrive and lower the odds every racer
      // started before any of them heard about the others. Not a hard guarantee —
      // gossip can still lag past this window — just cheap, bounded mitigation.
      startDelayMs = liveCount * 400 + Math.floor(Math.random() * 300);
    }
    this._activeJobIds.add(job.id);
    this._processJobInBackground(job, startDelayMs).catch(e => {
      console.error('[job bg]', e.message);
    });
    return true;
  }

  _drainJobQueue() {
    const cap = this._localSlotCap();
    while (this._pendingJobQueue.length > 0 && this._activeJobIds.size < cap) {
      const next = this._pendingJobQueue.shift();
      if (this.jobQueue.completed.has(next.id)) {
        console.log(`[DAI-Miner] Skipping ${next.id} — already claimed by a peer`);
        continue;
      }
      const existing = this.jobResults?.get(next.id);
      if (existing && (existing.status === 'done' || existing.status === 'computing')) {
        console.log(`[DAI-Miner] Skipping ${next.id} — already processed`);
        continue;
      }
      if (!this._startJob(next)) continue;
    }
    if (this._activeJobIds.size === 0) console.log('[DAI-Miner] Job queue drained — idle');
  }

  _inflightClaimsFor(worker, now = Date.now()) {
    let n = 0;
    for (const [jobId, m] of this._liveClaims) {
      const rec = this.jobResults?.get(jobId);
      if (rec && (rec.status === 'done' || rec.status === 'error')) continue;
      if (this.jobQueue?.completed?.has(jobId)) continue;
      const at = m.get(worker);
      if (at != null && now - at <= CLAIM_LEASE_MS) n++;
    }
    return n;
  }

  // ── Pull-based compute worker (bootnode job board) ──────────────────────────
  // Poll the bootnode for open compute jobs, claim one, compute it locally, and
  // post the result back. Works through NAT (all connections are outbound), so a
  // home miner earns compute rewards without being publicly reachable.
  startBoardWorker() {
    if (this.config.computeWorker === false) return;
    const bootnode = (this.config.bootnodes && this.config.bootnodes[0]) || null;
    if (!bootnode) return;
    if (!this.identityWallet?.signingPublicKey || !this.identityWallet?.sign) {
      console.warn('[DAI-Worker] No identity signing key — compute worker disabled.');
      return;
    }
    this._boardBase = bootnode.replace(/\/$/, '');
    const intervalMs = this.config.boardPollMs || 4_000;
    this._boardBusy = false;
    this._boardWorkerTimer = setInterval(() => this._pollBoardOnce().catch(() => {}), intervalMs);
    console.log(`[DAI-Worker] Pull-based compute worker polling ${this._boardBase}/jobboard every ${intervalMs / 1000}s`);
  }

  _signBoardAction(action, extra, timestamp) {
    const signingPublicKey = this.identityWallet.signingPublicKey;
    const canonical = Wallet.deriveAddressFromSigningKey(signingPublicKey);
    const payload = JSON.stringify({ action, wallet: canonical, timestamp, ...extra });
    return { wallet: canonical, signingPublicKey, signature: this.identityWallet.sign(payload) };
  }

  async _pollBoardOnce() {
    if (this._boardBusy || this._syncInProgress) return;
    const base = this._boardBase;
    // Fetch a small batch, not just the top job: if a faster peer already grabbed
    // the first one (or the board is holding it back on our cooldown), we try the
    // next instead of wasting the whole poll interval.
    const listRes = await fetch(`${base}/jobboard/open?limit=5`,
      { signal: AbortSignal.timeout(10_000) });
    if (!listRes.ok) return;
    const { jobs } = await listRes.json();
    if (!jobs?.length) return;

    this._boardBusy = true;
    try {
      let claimed = null;
      for (const job of jobs) {
        // Claim (atomic on the board — a non-ok means another worker won the race,
        // or the board is enforcing our fairness cooldown; either way, try the next).
        const ts = Date.now();
        const claimRes = await fetch(`${base}/jobboard/claim`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jobId: job.id, timestamp: ts, ...this._signBoardAction('claim-job', { jobId: job.id }, ts) }),
          signal: AbortSignal.timeout(10_000),
        });
        if (claimRes.ok) { claimed = (await claimRes.json()).job; break; }
        // A cooldown applies to us globally, not to this specific job — stop trying
        // the rest of the batch this round.
        if (claimRes.status === 409) {
          const body = await claimRes.json().catch(() => ({}));
          if (body.code === 'CLAIM_COOLDOWN' || body.code === 'WORKER_BUSY') break;
        }
      }
      if (!claimed) return;
      const ready = prepareJob(claimed) || claimed;
      console.log(`[DAI-Worker] Claimed board job ${ready.id} (${ready.type}) — computing…`);

      const result = await this._computeBoardJob(ready);
      if (!result) return;

      const ts2 = Date.now();
      const postRes = await fetch(`${base}/jobboard/result`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: claimed.id, result, timestamp: ts2, ...this._signBoardAction('job-result', { jobId: claimed.id }, ts2) }),
        signal: AbortSignal.timeout(15_000),
      });
      if (postRes.ok) console.log(`[DAI-Worker] Completed board job ${claimed.id} ✓`);
    } finally {
      this._boardBusy = false;
    }
  }

  // ── Proposer role: pay board workers ───────────────────────────────────────
  // Pull results computed by board workers (incl. NAT'd nodes), validate them,
  // and queue them for inclusion in the next block so calculateBlockRewards pays
  // the worker via coinbase workerRewards. Only reachable/mining nodes do this.
  startBoardResultCollector() {
    const bootnode = (this.config.bootnodes && this.config.bootnodes[0]) || null;
    if (!bootnode) return;
    this._boardResultBase = bootnode.replace(/\/$/, '');
    const intervalMs = this.config.boardResultPollMs || 20_000;
    this._resultCollectorTimer = setInterval(() => this._collectBoardResults().catch(() => {}), intervalMs);
    console.log(`[DAI-Miner] Board result collector active — paying compute workers from ${this._boardResultBase}`);
  }

  async _collectBoardResults() {
    if (this._syncInProgress) return;
    const base = this._boardResultBase;
    const r = await fetch(`${base}/jobboard/pending-results?limit=20`, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return;
    const { results } = await r.json();
    if (!results?.length) return;

    const includedJobIds = [];
    for (const row of results) {
      const { jobId, worker, result, jobType, requesterAddress, maxBudget, currency, paymentTx } = row;
      if (!worker || !result || this.minedRequestIds.has(jobId)) continue;
      if (this.pendingValidResults.some(pr => pr.requestId === jobId)) continue;

      // Fee-required jobs (skill/compute): settle the escrowed fee to the worker
      // via job-escrow + job-settled transitions instead of a coinbase reward.
      // Also queue job-submitted + the (sealed) result so the job stays on the
      // chain after the board drops its in-memory copy.
      if (FEE_REQUIRED_JOB_TYPES.has(jobType)) {
        const settled = await this._settleBoardFeeJob({ jobId, worker, requesterAddress, maxBudget, currency, paymentTx, result });
        if (settled) {
          console.log(`[DAI-Miner] Settled board fee job ${jobId} → worker ${worker.slice(0, 12)}… (${maxBudget} μDAI)`);
          this._queueBoardJobRecord(row);
        }
        includedJobIds.push(jobId); // consume regardless (invalid payment shouldn't loop forever)
        continue;
      }

      if ((result.type || 'verdict') !== 'verdict') continue; // only verdict work is coinbase-rewarded here

      const sr = new ScanResult({
        requestId: jobId,
        address: result.address,
        verdict: result.verdict,
        confidence: result.confidence,
        reasoning: result.reasoning,
        signalsUsed: result.signalsUsed || [],
        methodsCount: result.methodsCount,
        computationTimeMs: result.computationTimeMs,
        minerWallet: worker,          // ← the worker who computed it gets rewarded
        methodsHash: result.methodsHash,
        realDAIUsed: result.realDAIUsed,
        profile: result.profile || null,
      });

      const check = await validateResultWork(sr, { id: jobId, payload: { address: result.address } });
      if (!check.isValid) {
        console.warn(`[DAI-Miner] Board result for ${jobId} failed validation (${check.errors?.[0]}) — not rewarding`);
        includedJobIds.push(jobId); // consume it so it isn't re-offered forever
        continue;
      }
      sr.isValidWork = true;
      this.pendingValidResults.push(sr);
      this._persistPendingResults();
      includedJobIds.push(jobId);
      console.log(`[DAI-Miner] Queued board result ${jobId} for reward → worker ${worker.slice(0, 12)}…`);
    }

    if (includedJobIds.length) {
      const ts = Date.now();
      await fetch(`${base}/jobboard/mark-included`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobIds: includedJobIds, timestamp: ts, ...this._signBoardAction('mark-included', { jobIds: includedJobIds }, ts) }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => {});
    }
  }

  // Verify a board fee job's payment and settle the escrowed fee to the worker.
  // Emits job-escrow + job-settled stateTransitions (applied deterministically by
  // every node), so the debit from the requester and credit to the worker land on
  // the canonical chain. Returns true on success.
  //
  // Metered on `result.tokensUsed`, same formula as local settlement — but that
  // number is self-reported by the worker who posted the result (see
  // job-board.js postResult), and nothing here verifies it against the actual
  // prompt/reply. A dishonest worker can currently misreport it. Accepted gap
  // for now: real verification (re-checking token count from the stored
  // prompt/reply) is a separate piece of work this does not build.
  //
  // Splits Phase 2 fan-out contributions the same way the local-compute
  // settlement path does (see _cascadeFanOutActive) — a board-claimed
  // 'compute' job whose cascade fanned sub-tasks out to other peers pays each
  // contributor its share, not the whole fee to the single claiming worker.
  // result.contributions is self-reported by that worker (see
  // _computeBoardJob's routed-compute branch), same trust level as
  // result.tokensUsed below — nothing here re-verifies either against the
  // actual prompt/reply/sub-task work.
  async _settleBoardFeeJob({ jobId, worker, requesterAddress, maxBudget, currency, paymentTx, result }) {
    if (this._appliedEscrowJobIds.has(jobId)) return false;
    if (!requesterAddress || !(maxBudget > 0) || !paymentTx?.signature || typeof paymentTx?.nonce !== 'number') {
      console.warn(`[DAI-Miner] Board fee job ${jobId}: missing/invalid payment — not settling`);
      return false;
    }
    const senderWallet = this.walletManager.loadWallet(requesterAddress);
    if (!senderWallet?.signingPublicKey) {
      console.warn(`[DAI-Miner] Board fee job ${jobId}: requester has no registered signing key — not settling`);
      return false;
    }
    const expectedHash = computeBoardJobPaymentHash({ jobId, requesterAddress, amount: maxBudget, nonce: paymentTx.nonce });
    const boardPayWhy = Wallet.authorizeSignature(
      senderWallet.signingPublicKey, expectedHash, paymentTx.signature,
      paymentTx.mldsaPublicKey, paymentTx.mldsaSignature,
      this.txLedger?.mldsaKeys?.get(requesterAddress) || null,
    );
    if (paymentTx.txHash !== expectedHash || boardPayWhy) {
      console.warn(`[DAI-Miner] Board fee job ${jobId}: invalid payment proof — not settling`);
      return false;
    }

    // Escrow (nonce-checked debit of the requester), then settle in full to the worker.
    const escrowTransition = {
      type: 'job-escrow', jobId, requesterAddress, minerAddress: worker,
      amount: maxBudget, paymentTxHash: expectedHash, unverified: false,
      nonce: paymentTx.nonce, timestamp: Date.now(),
    };
    const applied = await this._applyEscrow(escrowTransition);
    if (applied !== true) {
      console.warn(`[DAI-Miner] Board fee job ${jobId}: escrow debit failed (${applied}) — not settling`);
      return false;
    }
    this.pendingBrainTransitions.push(escrowTransition);

    const gasPrice = gasPriceFor(currency, this.config);
    const { fee, refund } = settleFee(result?.tokensUsed, gasPrice, maxBudget);
    let contributions = null;
    let minerFee = fee;
    if (this._cascadeFanOutActive() && result?.contributions?.length) {
      const split = splitContributions(fee, result.contributions, worker);
      if (split.payouts.length) { contributions = split.payouts; minerFee = split.minerFee; }
    }
    const settled = {
      type: 'job-settled', jobId, requesterAddress, minerAddress: worker,
      actualTokens: result?.tokensUsed ?? null, actualFee: minerFee, refund, gasPrice,
      ...(contributions ? { contributions } : {}),
      ...(currency && currency !== 'DAI' ? { currency } : {}),
      completedAt: Date.now(),
    };
    this._applySettlement(settled);
    this.pendingBrainTransitions.push(settled);
    return true;
  }

  /**
   * Put a finished board job on the chain: a job-submitted transition (prompt
   * sealed when the requester sent an encryption key) and a scan result whose
   * profile holds replyCipher or skillOutput. That is what /job/:id and
   * /api/wallet/jobs read after the board forgets the job.
   */
  _queueBoardJobRecord(row) {
    const { jobId, worker, result, jobType, requesterAddress, maxBudget, encPub, mlkemPub, prompt, model, skillId, dataset } = row || {};
    if (!jobId || this.minedRequestIds.has(jobId)) return;
    if (!this._gossipedJobTransitions.has(`${jobId}:job-submitted`)) {
      const text = prompt ? String(prompt) : '';
      const encrypted = !!encPub;
      const submitted = {
        type: 'job-submitted',
        jobId,
        jobType: jobType || 'compute',
        skillId: skillId || result?.skillId || null,
        requesterAddress: requesterAddress || null,
        maxBudget: maxBudget || 0,
        promptPreview: encrypted ? null : (text.slice(0, PROMPT_PREVIEW_MAX) || null),
        promptCipher: encrypted && text ? sealChat(encPub, text, mlkemPub) : null,
        encrypted,
        model: model || result?.modelUsed || result?.profile?.model || null,
        dataset: dataset || null,
        timestamp: Date.now(),
      };
      this.pendingBrainTransitions.push(submitted);
      this._gossipedJobTransitions.add(`${jobId}:job-submitted`);
      this._persistPendingTransitions();
      this.gossip?.publish?.('job-transition', submitted).catch(() => {});
    }
    if (this.pendingValidResults.some(pr => pr.requestId === jobId)) return;

    let profile = result?.profile || null;
    let verdict = result?.verdict || null;
    if (!profile && (result?.type === 'skill' || jobType === 'skill') && result?.output != null) {
      profile = { skillOutput: result.output, skillId: result.skillId || skillId || null };
      verdict = 'SKILL_RESULT';
    }
    if (!profile && !verdict) return;
    if (!verdict) verdict = jobType === 'skill' ? 'SKILL_RESULT' : 'COMPUTE_RESULT';

    const sr = new ScanResult({
      requestId: jobId,
      address: result?.address || 'compute-job',
      verdict,
      confidence: result?.confidence ?? 1,
      reasoning: result?.reasoning || `Board ${jobType || 'compute'} job`,
      signalsUsed: result?.signalsUsed || [],
      modelUsed: result?.modelUsed || model || null,
      computationTimeMs: result?.computationTimeMs || 1,
      minerWallet: worker,
      methodsHash: result?.methodsHash || 'compute',
      methodsCount: result?.methodsCount || 0,
      realDAIUsed: false,
      profile,
    });
    this.pendingValidResults.push(sr);
    this._persistPendingResults();
  }

  /** Status/result bodies for a job that lives on the board or the chain, not in this process. */
  _externalJobBodies(jobId, status, rec) {
    let profile = rec?.profile || null;
    // Same loopback decrypt as the local-job path: a paid reply computed by a peer
    // miner is sealed to the requester's key on the chain/board. If this node holds
    // that key (it's the requester, paying itself), open it for the local UI.
    if (profile?.encrypted && profile?.replyCipher && !profile?.computeOutput) {
      const decryptKey = this._encKeyFor(rec?.requesterAddress);
      const plaintext = decryptKey ? extractReplyText({ profile }, decryptKey) : '';
      if (plaintext) profile = { ...profile, computeOutput: plaintext };
    }
    profile = presentProfile(jobPrompt(rec), profile);
    const done = status === 'done' && !!(profile || rec?.verdict);
    return {
      statusBody: {
        jobId,
        status: done ? 'done' : status,
        address: rec?.address || undefined,
        source: rec?.source || (rec?.mined ? 'chain' : 'board'),
      },
      resultBody: done ? {
        jobId,
        address: rec?.address || null,
        verdict: rec?.verdict || null,
        confidence: rec?.confidence ?? null,
        reasoning: rec?.reasoning || null,
        profile,
        evidence: null,
        minerWallet: rec?.minerWallet || null,
        receipt: rec?.receipt || null,
      } : null,
    };
  }

  async _lookupExternalJob(jobId) {
    const chainRec = findJobRecord(this.chain, jobId);
    if (chainRec?.profile || chainRec?.verdict) {
      return this._externalJobBodies(jobId, 'done', { ...chainRec, source: 'chain' });
    }
    for (const bootnode of (this.config.bootnodes || [])) {
      try {
        const base = String(bootnode).replace(/\/$/, '');
        const r = await fetch(`${base}/jobboard/status?jobId=${encodeURIComponent(jobId)}`, { signal: AbortSignal.timeout(6000) });
        if (!r.ok) continue;
        const s = await r.json();
        if (!s || s.error || !s.status) continue;
        const status = s.status === 'done' ? 'done' : (s.status === 'claimed' ? 'computing' : 'queued');
        const result = s.result || {};
        const profile = result.profile
          || (result.output != null ? { skillOutput: result.output, skillId: result.skillId || null } : null);
        return this._externalJobBodies(jobId, status, {
          verdict: result.verdict || null,
          profile,
          reasoning: result.reasoning || null,
          minerWallet: s.worker || result.minerWallet || null,
          address: result.address || null,
          receipt: result.receipt || null,
          source: s.source || 'board',
        });
      } catch { /* next bootnode */ }
    }
    if (chainRec) return this._externalJobBodies(jobId, 'queued', { ...chainRec, source: 'chain' });
    return null;
  }

  // ── Durable pending-transition queue ────────────────────────────────────────
  // Mirrors the pending-reward queue below. State transitions carry the on-chain
  // half of P2P escrow: without them the ledger replay never sees the movement.
  _loadPendingTransitions() {
    try {
      if (!fs.existsSync(this._pendingTransitionsPath)) return [];
      const raw = JSON.parse(fs.readFileSync(this._pendingTransitionsPath, 'utf8'));
      if (!Array.isArray(raw)) return [];
      const out = raw.filter(t => t && typeof t.type === 'string');
      if (out.length) console.log(`[DAI-Miner] Restored ${out.length} pending state transition(s) from disk`);
      return out;
    } catch (e) {
      console.warn('[DAI-Miner] Could not load pending-transitions queue:', e.message);
      return [];
    }
  }

  _persistPendingTransitions() {
    try {
      fs.mkdirSync(path.dirname(this._pendingTransitionsPath), { recursive: true });
      const tmp = this._pendingTransitionsPath + '.tmp';
      // Write-then-rename so a crash mid-write cannot leave a truncated queue.
      fs.writeFileSync(tmp, JSON.stringify(this.pendingBrainTransitions));
      fs.renameSync(tmp, this._pendingTransitionsPath);
    } catch (e) {
      console.warn('[DAI-Miner] Could not persist pending-transitions queue:', e.message);
    }
  }

  /**
   * Queue a P2P escrow transition for the next block, persist it, and gossip
   * the signed object so a *different* miner can include it. `appliedLocally`
   * means this node already moved RAM (the API path); gossip receivers leave
   * RAM alone until the block lands.
   */
  _pendingTransitionKey(t) {
    return channelTransitionKey(t) || p2pTransitionKey(t);
  }

  _queueP2PTransition(transition, { auth = null, appliedLocally = true } = {}) {
    if (!transition?.type) return false;
    const channel = isChannelTransition(transition);
    const t = auth ? { ...transition, _auth: auth } : { ...transition };
    const key = this._pendingTransitionKey(t);
    if (key && this.pendingBrainTransitions.some(x => this._pendingTransitionKey(x) === key)) return false;
    // A channel debit happens in the ledger when the block lands, not here.
    if (appliedLocally && key && !channel) this._appliedP2PIds.add(key);
    this.pendingBrainTransitions.push(t);
    this._persistPendingTransitions();
    if (appliedLocally) {
      const topic = channel ? 'channel-transition' : 'p2p-transition';
      this.gossip?.publish?.(topic, t)?.catch?.(() => {});
    }
    return true;
  }

  _dropQueuedP2PTransition(t) {
    const key = this._pendingTransitionKey(t);
    if (!key) return;
    const before = this.pendingBrainTransitions.length;
    this.pendingBrainTransitions = this.pendingBrainTransitions.filter(x => this._pendingTransitionKey(x) !== key);
    if (this.pendingBrainTransitions.length !== before) this._persistPendingTransitions();
  }

  // ── Durable pending-reward queue ────────────────────────────────────────────
  _loadPendingResults() {
    try {
      if (!fs.existsSync(this._pendingResultsPath)) return [];
      const raw = JSON.parse(fs.readFileSync(this._pendingResultsPath, 'utf8'));
      if (!Array.isArray(raw)) return [];
      const out = [];
      for (const d of raw) {
        if (!d?.requestId) continue;
        const sr = new ScanResult(d);
        if (d.signingPublicKey) sr.signingPublicKey = d.signingPublicKey;
        sr.isValidWork = d.isValidWork !== false;
        out.push(sr);
      }
      if (out.length) console.log(`[DAI-Miner] Restored ${out.length} pending compute reward(s) from disk`);
      return out;
    } catch (e) {
      console.warn('[DAI-Miner] Could not load pending-results queue:', e.message);
      return [];
    }
  }

  _persistPendingResults() {
    try {
      fs.mkdirSync(path.dirname(this._pendingResultsPath), { recursive: true });
      const tmp = this._pendingResultsPath + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.pendingValidResults.map(r => ({ ...r }))));
      fs.renameSync(tmp, this._pendingResultsPath);
    } catch (e) {
      console.warn('[DAI-Miner] Could not persist pending-results queue:', e.message);
    }
  }

  /**
   * Auto-route a compute prompt through the skill-trigger matcher (the same
   * `_routeMessage` used by /chat/ask), so "search the web: …" and other triggers work
   * for API/board compute jobs — not just interactive chat. Returns
   * { reply, skillId, skillOutput, tokensUsed } when a skill matched and produced an
   * answer, or null to fall back to the raw LLM. Never throws (routing is best-effort).
   */
  // budget: { maxBudget, gasPrice } — forwarded into _runTaskCascade so a
  // paid job's cascade never spends more tokens than the requester escrowed
  // (see _runTaskCascade's own comment). Omitted by the free, uncapped
  // Private-mode /api/chat caller.
  async _nodeOfferSystem(prompt) {
    try {
      const offer = await offerForJob(getBrainDataDir(), prompt);
      if (!offer.catalog && !offer.text) return '';
      return [
        'Files and programs on this node. Read a file when the job is about it. A program runs on this computer.',
        offer.catalog,
        offer.text ? `Related file text:\n${offer.text}` : '',
      ].filter(Boolean).join('\n');
    } catch {
      return '';
    }
  }

  async _routeComputePrompt(prompt, model, budget = {}) {
    const deliver = (out) => (out?.reply ? { ...out, reply: presentChatReply(prompt, out.reply) } : out);
    try {
      const offer = await offerForJob(getBrainDataDir(), prompt);
      if (offer.text) {
        const reply = (await this._llmChat(
          [
            { role: 'system', content: `Answer from the file text when it bears on the job.\n\n${offer.catalog}\n\n${offer.text}` },
            { role: 'user', content: prompt },
          ],
          { model, timeoutMs: 40_000 },
        )).trim();
        if (reply) {
          return deliver({
            reply,
            skillId: 'node-files',
            tokensUsed: Math.ceil((prompt.length + reply.length) / 4),
          });
        }
      }
    } catch (e) {
      console.warn('[compute] node files failed:', e.message);
    }
    let route;
    try { route = await this._routeMessage(prompt); } catch { return null; }
    if (!route) return null;

    // Mixed task cascade (skills + MCP + datasets + media) — full executor
    if (route.type === 'tasks' && route.tasks) {
      try {
        const { reply, results, tokensUsed, contributions } = await this._runTaskCascade(route.tasks, { model, message: prompt, ...budget });
        if (reply) return deliver({ reply, skillId: 'task-cascade', results, tokensUsed, contributions });
      } catch (e) {
        console.warn('[compute] task cascade failed:', e.message);
      }
      return null;
    }
    // Multi-skill cascade
    if (route.type === 'cascade' && route.tasks) {
      try {
        const { reply, results, tokensUsed, contributions } = await this._runTaskCascade(route.tasks, { model, message: prompt, ...budget });
        if (reply) return deliver({ reply, skillId: 'cascade', results, tokensUsed, contributions });
      } catch { /* fall through */ }
    }
    if (route.type === 'cascade' && route.jobs?.length) {
      try {
        const plan = {
          type: 'tasks',
          stages: [route.jobs.map(j => ({
            kind: 'skill', id: `skill:${j.skillId}`, skillId: j.skillId,
            input: j.input, skillContext: j.skillContext, segment: prompt,
          }))],
          reason: route.reason,
        };
        const { reply, results, tokensUsed, contributions } = await this._runTaskCascade(plan, { model, message: prompt, ...budget });
        if (reply) return deliver({ reply, skillId: 'cascade', results, tokensUsed, contributions });
      } catch { /* fall through */ }
    }
    if (route.type === 'sequence') {
      const seq = await this._answerSequence(route, { model, message: prompt });
      return seq ? deliver({ reply: seq.reply, skillId: seq.skillId, tokensUsed: seq.tokensUsed }) : null;
    }
    if (route.type === 'hf-model') {
      const hf = await this._answerHfModel(route, { model });
      return hf ? deliver({ reply: hf.reply, skillId: hf.skillId, tokensUsed: hf.tokensUsed }) : null;
    }
    if (route.type === 'dataset') {
      // A job has no human to approve a download mid-run — needsDownload just
      // means "can't answer this way", same as any other unmatched route.
      const ds = await this._answerDataset(route, { model, message: prompt, history: [] });
      return (ds && !ds.needsDownload) ? deliver({ reply: ds.reply, skillId: ds.skillId, tokensUsed: ds.tokensUsed }) : null;
    }
    if (route.type !== 'skill') return null;
    const skillEntry = skillsManager.getSkill(route.skillId);
    if (!skillEntry) return null;
    try {
      // Executable builtin skill: fetch its data, then let the LLM turn it into an answer.
      if (skillEntry.private === true && skillEntry.code) {
        const skillStarted = Date.now();
        const { output, tokensUsed: skillTokens = 0, computeMs = 0 } = await skillsManager.runSkill(route.skillId, route.input, this.config);
        const skillMs = computeMs || (Date.now() - skillStarted);
        const systemContent = _skillLlmSystemPrompt(route.skillId, skillEntry.context);
        const dataLimit = SOCIAL_SKILL_IDS.has(route.skillId) ? 12000 : 6000;
        const dataStr = JSON.stringify(output, null, 2).slice(0, dataLimit);
        const userContent = `Fetched data:\n${dataStr}\n\nUser question: ${prompt}`;
        const llmReply = await this._llmChat(
          [{ role: 'system', content: systemContent }, { role: 'user', content: userContent }],
          { model, timeoutMs: 40_000 },
        );
        const reply = presentChatReply(prompt, (llmReply || '').trim() || _formatSkillOutputFallback(route.skillId, output));
        const tokensUsed = Math.max(skillTokens, Math.ceil((prompt.length + reply.length) / 4));
        return {
          reply, skillId: route.skillId, skillOutput: output, tokensUsed, computeMs: skillMs,
          results: [{
            id: `skill:${route.skillId}`, kind: 'skill', skillId: route.skillId,
            ok: true, ms: skillMs, tokensUsed, output,
          }],
        };
      }
      // Knowledge-only skill: answer from its reference context (no fetch).
      if (skillEntry.private === true && !skillEntry.code && skillEntry.context) {
        const systemContent = knowledgeSkillSystemPrompt(route.skillId, skillEntry.context);
        const knowledgeStarted = Date.now();
        const reply = (await this._llmChat(
          [{ role: 'system', content: systemContent }, { role: 'user', content: prompt }],
          { model, timeoutMs: 40_000 },
        )).trim();
        if (reply) {
          const tokensUsed = Math.ceil((prompt.length + reply.length) / 4);
          const ms = Date.now() - knowledgeStarted;
          return deliver({
            reply, skillId: route.skillId, skillOutput: null, tokensUsed, computeMs: ms,
            results: [{
              id: `skill:${route.skillId}`, kind: 'skill', skillId: route.skillId,
              ok: true, ms, tokensUsed, output: reply,
            }],
          });
        }
      }
    } catch (e) {
      console.warn(`[compute-route] skill ${route.skillId} failed — falling back to raw LLM:`, e.message);
    }
    return null;
  }

  /**
   * Non-chat QVAC work (embed, image, speech, OCR, …) shared by /api/chat and
   * compute jobs. A normal prompt returns null and the caller keeps chatting.
   * Audio plus a real question returns { inject } so the transcript is prepended.
   * The chat model is not passed in: spec.model comes only from payload.model.
   */
  async _runExplicitQvacTask({ prompt, files, payload, model }) {
    const spec = resolveQvacTask({
      task: payload?.task,
      prompt,
      payload,
      files,
    });
    const qvac = await getQvacModels();
    if (spec.task === 'chat' && spec.injectTranscript) {
      if (!qvac?.runTask) return null;
      const heard = await qvac.runTask(
        { task: 'transcribe', files: (files || []).filter(f => f && f.kind === 'audio') },
        { timeLimit: 180000 },
      );
      if (heard?.text) return { inject: `Transcript of the attached audio:\n${heard.text}\n\n` };
      return null;
    }
    if (spec.task === 'chat') return null;
    if (!qvac?.runTask) throw new Error('QVAC task runner is not available');
    const out = await qvac.runTask(spec, { timeLimit: 180000 });
    if (!out?.text) throw new Error(`QVAC task "${spec.task}" produced no output`);
    return {
      reply: out.text,
      model: out.model || model,
      tokensUsed: out.tokensUsed || Math.max(1, Math.ceil(out.text.length / 4)),
      task: spec.task,
    };
  }

  async _computeBoardJob(job) {
    const start = Date.now();
    try {
      job = prepareJob(job) || job;
    } catch (e) {
      if (e instanceof BadIdentityJob || e?.code === 'BAD_IDENTITY_JOB') return null;
      throw e;
    }
    try {
      if (isIdentityScanJob(job)) {
        const v = await computeVerdictWithExistingDai(job, this.config);
        const activeSignals = this.methodsManager?.getActiveMethods().length || 0;
        return {
          type: 'compute',
          skillId: 'dai_identity',
          address: job.payload?.address,
          verdict: v.verdict,
          confidence: v.confidence,
          reasoning: v.reasoning,
          profile: v.profile,
          methodsHash: v.methodsHash,
          signalsUsed: v.signalsUsed,
          methodsCount: v.methodsCount ?? (v.signalsUsed?.length || 0),
          realDAIUsed: v.realDAIUsed,
          tokensUsed: v.actualTokens || estimateTokens(activeSignals, job.payload?.address),
          computationTimeMs: Date.now() - start,
        };
      }
      // A pinned skill is a compute subprocess. dai_identity is the scan above.
      if (job.skillId && !job.exec && !isIdentitySkill(job.skillId)) {
        if (!this.isSkillEnabled(job.skillId)) return null;
        const boardEntry = skillsManager.getSkill(job.skillId);
        let output, tokensUsed, computeMs = 0;
        if (boardEntry && !boardEntry.code && boardEntry.context) {
          const ran = await this._runSkillForCascade(job.skillId, job.payload || {}, { model: job.model || this.config.model });
          output = ran.output;
          tokensUsed = ran.tokensUsed || 0;
          computeMs = ran.computeMs || 0;
        } else {
          const ran = await skillsManager.runSkill(job.skillId, job.payload, this.config, job.maxBudget);
          output = ran.output;
          tokensUsed = ran.tokensUsed;
          computeMs = ran.computeMs || 0;
        }
        const skillMs = computeMs || (Date.now() - start);
        const receipt = buildReceipt({
          skill: { id: job.skillId, tokensUsed, computeMs: skillMs, output, ok: true },
          tokensUsed,
          contributions: this.config.wallet ? [{ address: this.config.wallet, tokensUsed: tokensUsed || 0 }] : [],
          fee: { spent: 0, cap: job.maxBudget || 0, currency: job.currency || 'DAI' },
        });
        this._storeReceipt(job.id, receipt);
        return { type: 'skill', skillId: job.skillId, output, tokensUsed, computationTimeMs: skillMs, receipt };
      }
      if (job.exec) {
        const ran = await this._runExecJob(job);
        const receipt = buildReceipt({
          results: (ran.steps || []).map((s, i) => ({
            id: `exec:${i}`, kind: 'exec', ref: String(job.exec.lang || 'exec'),
            ok: s.ok !== false, ms: s.ms || 0, output: s.output, error: s.error,
          })),
          fee: { spent: 0, cap: job.maxBudget || 0, currency: job.currency || 'DAI' },
        });
        this._storeReceipt(job.id, receipt);
        return {
          type: 'compute',
          verdict: 'EXEC_RESULT',
          address: 'exec',
          output: ran.output,
          ok: ran.ok,
          profile: { computeOutput: ran.output, exec: job.exec.lang, ok: ran.ok },
          tokensUsed: 0,
          computationTimeMs: Date.now() - start,
          receipt,
        };
      }
      // Compute (LLM) board jobs — run QVAC just like the /job HTTP path.
      // Anything that is not an identity scan is compute, including a job that
      // arrived labeled verdict with no address or domain.
      if (job.type === 'compute') {
        const dataset = job.dataset || job.datasetId || null;
        let prompt  = job.payload?.prompt || job.payload?.message || job.payload?.question;
        if (!prompt && !job.payload?.attachments?.length) throw new Error('payload.prompt is required for compute jobs');
        if (!prompt) prompt = 'Please analyze the attached file(s).';

        let boardMessages = null;
        let hasImages = false;
        let boardFiles = [];
        if (Array.isArray(job.payload?.attachments) && job.payload.attachments.length) {
          const { files, errors } = materializeAttachments(job.payload.attachments, { maxBytes: MAX_ATTACHMENT_BYTES });
          boardFiles = files;
          if (errors.length && !files.length) throw new Error(errors.join('; '));
          const applied = applyAttachmentsToMessages([{ role: 'user', content: prompt }], files);
          boardMessages = applied.messages;
          hasImages = applied.hasImages;
          prompt = applied.messages.find(m => m.role === 'user')?.content || prompt;
        }
        let model = this._resolveRequestModel(job.model || this.config.model, { hasImages });
        const boardTask = await this._runExplicitQvacTask({
          prompt, files: boardFiles, payload: job.payload, model,
        });
        if (boardTask?.inject) {
          prompt = boardTask.inject + prompt;
          if (boardMessages?.[0] && typeof boardMessages[0].content === 'string') {
            boardMessages[0].content = boardTask.inject + boardMessages[0].content;
          }
        }
        if (boardTask?.reply) {
          const shown = presentChatReply(prompt, boardTask.reply);
          const usedModel = boardTask.model || model;
          const { encrypt: encReply, encPub: replyEncPub, mlkemPub: replyMlkem } = this._chatVisibility(job);
          const profile = encReply
            ? { computeOutput: null, replyCipher: sealChat(replyEncPub, shown, replyMlkem), encrypted: true, model: usedModel, task: boardTask.task }
            : { computeOutput: shown, model: usedModel, task: boardTask.task };
          return {
            type: 'compute',
            verdict: 'COMPUTE_RESULT',
            address: job.payload?.address || 'compute-job',
            confidence: 1,
            reasoning: `Compute job ran QVAC task ${boardTask.task}`,
            profile,
            modelUsed: usedModel,
            tokensUsed: boardTask.tokensUsed,
            signalsUsed: [],
            methodsHash: this.methodsManager?.getStatus().hash || 'compute',
            methodsCount: 0,
            realDAIUsed: false,
            computationTimeMs: Date.now() - start,
          };
        }
        // Computed once, up front, so the same price bounds both cascade
        // token spend (below) and raw-LLM output length (outputTokenCap,
        // further down) — this.config.gasPrice alone ignores job.currency.
        const gasPrice = gasPriceFor(job.currency, this.config);

        // Auto-route through task cascade / skills (unless dataset pinned, route:false, or image/audio).
        const boardMedia = hasImages || attachmentBypassesRouter(boardFiles);
        if (!dataset && job.route !== false && job.payload?.route !== false && !boardMedia) {
          const routed = await this._routeComputePrompt(withProgramId(prompt, job.programId || job.payload?.programId), model, { maxBudget: job.maxBudget, gasPrice });
          if (routed) {
            const receipt = this._attachRoutedReceipt(job, routed, 0);
            const { encrypt: encR, encPub: encPubR, mlkemPub: mlkemR } = this._chatVisibility(job);
            const profileR = encR
              ? { computeOutput: null, replyCipher: sealChat(encPubR, routed.reply, mlkemR), encrypted: true, model, skillId: routed.skillId }
              : { computeOutput: routed.reply, model, skillId: routed.skillId };
            return {
              type: 'compute',
              verdict: 'COMPUTE_RESULT',
              address: job.payload?.address || 'compute-job',
              confidence: 1,
              reasoning: `Compute job routed to ${routed.skillId || 'cascade'}`,
              profile: profileR,
              modelUsed: model,
              skillId: routed.skillId,
              tokensUsed: routed.tokensUsed,
              // Fan-out sub-task payouts, when this cascade dispersed work to
              // other peers — carried through to _settleBoardFeeJob so they
              // get paid their share instead of the single claiming worker
              // (this node) taking the whole fee. See _cascadeFanOutActive().
              ...(routed.contributions?.length ? { contributions: routed.contributions } : {}),
              ...(receipt ? { receipt } : {}),
              signalsUsed: [],
              methodsHash: this.methodsManager?.getStatus().hash || 'compute',
              methodsCount: 0,
              realDAIUsed: false,
              computationTimeMs: Date.now() - start,
            };
          }
        }

        const messages = [];
        let datasetUsed = null;
        const nodeOffer = await this._nodeOfferSystem(prompt);
        if (nodeOffer) messages.push({ role: 'system', content: nodeOffer });
        if (dataset) {
          const brainDataDir = getBrainDataDir();
          const localHit = brainDataDir
            ? await queryDataset(brainDataDir, dataset, { query: prompt, local: true }).catch(() => ({ notLocal: true }))
            : { notLocal: true };
          if (!localHit.notLocal) {
            if (localHit.enabled === false) throw new Error(`Dataset "${dataset}" is stored on this miner and not enabled`);
            messages.push({
              role: 'system',
              content: `You are answering from a file the operator added on this node.\nUse only these rows.\n\nDataset: ${dataset}\nRows:\n${localHit.slice || '(no matching rows)'}`,
            });
            datasetUsed = dataset;
          } else {
            if (!brainDataDir || !hfDatasetManager.isInstalled(brainDataDir, dataset)) {
              throw new Error(`Dataset "${dataset}" is not installed on this miner`);
            }
            const slice = hfDatasetManager.loadRelevantSlice(brainDataDir, dataset, prompt);
            messages.push({
              role: 'system',
              content: datasetJobSystemPrompt(dataset, slice),
            });
            datasetUsed = dataset;
          }
        }

        let history = Array.isArray(job.payload?.history) ? job.payload.history : [];
        if (job.requesterAddress) {
          const localRecords = this.jobResults ? Array.from(this.jobResults.values()) : [];
          const chainCtx = buildWalletJobContext(this.chain, job.requesterAddress, { limit: 20, localRecords, chatTurnLimit: 8, decryptKey: this._encKeyFor(job.requesterAddress) });
          history = _mergeHistoryWithChainTurns(history, chainCtx.chatTurns);
        }
        if (boardMedia) history = stripUnseenFileNotesFromMessages(history);
        for (const turn of history) {
          if (turn?.role && turn?.content && ['user', 'assistant', 'system'].includes(turn.role)) {
            messages.push({ role: turn.role, content: String(turn.content).slice(0, 8000) });
          }
        }
        if (boardMessages?.length) {
          for (const m of boardMessages) messages.push(m);
        } else {
          messages.push({ role: 'user', content: prompt });
        }

        const qvac = await getQvacModels();
        if (!qvac || !qvac.ENABLED) throw new Error('Inference backend (QVAC) is unavailable on this miner');
        const isPaid    = job.requesterAddress && job.maxBudget > 0;
        const promptEst = qvac.estimateMessagesTokens(messages);
        const hardCap   = isPaid ? outputTokenCap(job.maxBudget, gasPrice, promptEst) : 0;
        const maxOut = readMaxOutputTokens(job);
        const maxTokens = jobOutputLimit({
          maxOutputTokens: maxOut && !maxOut.invalid ? maxOut : null,
          maxBudget: job.maxBudget,
          gasPrice,
          promptTokens: promptEst,
        });
        const usage = await qvac.chat(messages, {
          model,
          timeLimit: hasImages ? 180_000 : 90_000,
          systemPrompt: datasetUsed ? undefined : DIRECT_SYSTEM_PROMPT,
          withUsage: true,
          hardTokenCap: hardCap,
          maxTokens,
        });
        if (usage == null || usage.text == null) throw new Error(`Model "${model}" produced no output on this miner`);
        const shown = presentChatReply(prompt, usage.text);

        const { encrypt: encReply, encPub: replyEncPub, mlkemPub: replyMlkem } = this._chatVisibility(job);
        const profile = encReply
          ? { computeOutput: null, replyCipher: sealChat(replyEncPub, shown, replyMlkem), encrypted: true, model, dataset: datasetUsed }
          : { computeOutput: shown, model, dataset: datasetUsed };

        return {
          type: 'compute',
          verdict: 'COMPUTE_RESULT',
          address: job.payload?.address || 'compute-job',
          confidence: 1,
          reasoning: `Compute job executed with model ${model}` + (datasetUsed ? ` over dataset ${datasetUsed}` : ''),
          profile,
          modelUsed: model,
          tokensUsed: usage.totalTokens || null,
          signalsUsed: [],
          methodsHash: this.methodsManager?.getStatus().hash || 'compute',
          methodsCount: 0,
          realDAIUsed: false,
          computationTimeMs: Date.now() - start,
        };
      }
      if (job.type !== 'verdict') {
        throw new Error('not an identity scan — verdict runs only for poh_identity on an address or web3 domain');
      }
      const v = await computeVerdictWithExistingDai(job, this.config);
      return {
        type: 'verdict',
        address: job.payload?.address,
        verdict: v.verdict, confidence: v.confidence, reasoning: v.reasoning,
        profile: v.profile, methodsHash: v.methodsHash,
        signalsUsed: v.signalsUsed, methodsCount: v.methodsCount ?? (v.signalsUsed?.length || 0),
        realDAIUsed: v.realDAIUsed,
        computationTimeMs: Date.now() - start,   // real compute time — anti-fraud checks require it
      };
    } catch (e) {
      console.warn(`[DAI-Worker] Compute failed for job ${job.id}: ${e.message}`);
      return null;
    }
  }

  async computeAndSubmitJob(job) {
    const start = Date.now();
    try {
      job = prepareJob(job) || job;
    } catch (e) {
      if (e instanceof BadIdentityJob || e?.code === 'BAD_IDENTITY_JOB') {
        console.warn(`[DAI-Miner] Bad identity job ${job?.id}: ${e.message}`);
        this._updateJob(job?.id, { status: 'error', error: e.message });
        return null;
      }
      throw e;
    }

    // ── Fanned-out cascade task (see CASCADE_TASK_JOB_TYPE / _cascadeFanOutActive
    // above). No escrow/settlement here — this node gets paid via the parent
    // cascade's own job-settled `contributions` once the whole cascade finishes.
    if (job.type === CASCADE_TASK_JOB_TYPE && job.payload?.cascadeTask) {
      try {
        let taskTokens = 0;
        const estTokens = (s) => Math.ceil(String(s ?? '').length / 4);
        const runners = {
          model: job.model || this.config.model,
          getBrainDataDir,
          queryLocalDataset: (datasetId, opts) => this._queryLocalDataset(datasetId, opts),
          runExec: async (spec) => this._runExecJob({
            exec: spec?.exec || spec,
            channel: spec?.channel || job.channel,
            channelId: spec?.channelId || job.channelId,
            quotedTick: spec?.quotedTick || job.quotedTick,
          }),
          launchProgram: (task) => this._launchStoredProgram(task),
          runSkill: async (skillId, input) => {
            const { output, tokensUsed } = await this._runSkillForCascade(skillId, input, { model: job.model || this.config.model });
            taskTokens += tokensUsed || estTokens(JSON.stringify(output));
            return output;
          },
          callMcp: async (toolName, args) => {
            if (!this.mcp?.callTool) throw new Error('MCP not initialized');
            await this._initMcp();
            const out = await this._dispatchMcp(toolName, args || {}, null);
            taskTokens += estTokens(out);
            return out;
          },
          llm: async (messages, opts = {}) => {
            const text = await this._llmChat(messages, { model: opts.model || job.model || this.config.model, timeoutMs: opts.timeoutMs || 60_000 });
            taskTokens += estTokens(text);
            return text;
          },
        };
        const prompt = job.payload.prompt || job.payload.cascadeTask.segment || job.payload.cascadeTask.query || '';
        const output = await runOneTask(job.payload.cascadeTask, runners, prompt, '', {});
        const result = {
          type: 'cascade-task', verdict: 'CASCADE_TASK_RESULT', address: 'cascade-task',
          output, tokensUsed: taskTokens, computationTimeMs: Date.now() - start,
        };
        this._updateJob(job.id, { status: 'done', result });
        if (!this.jobQueue.completed.has(job.id)) this.jobQueue.markCompleted(job.id);
        this.gossip.publish('job-result', { jobId: job.id, result, miner: this.config.wallet, ts: Date.now() }).catch(() => {});
      } catch (e) {
        console.warn(`[DAI-Worker] Cascade task ${job.id} failed:`, e.message);
        this._updateJob(job.id, { status: 'error', error: e.message });
      }
      return;
    }

    // ── Skill subprocess of compute ───────────────────────────────────────────
    // An identity scan is compute with skillId dai_identity. It is not a skill
    // subprocess and it is not a chat completion: the checker block at the
    // bottom runs it. Any other pinned skill runs inside this compute job.
    if (job.skillId && !job.exec && !isIdentityScanJob(job)) {
      // Gate: skill must be enabled on this node. Before giving up, try a peer
      // that self-reports it enabled (see _relayToPeerForSkill) — skip that
      // for a job already relayed here, so a skill nobody truly has enabled
      // can't bounce node to node instead of just failing.
      if (!this.isSkillEnabled(job.skillId)) {
        if (!job._relayed) {
          const peerResult = await this._relayToPeerForSkill(job).catch(() => null);
          if (peerResult) {
            console.log(`[DAI-Miner] Skill job ${job.id} (${job.skillId}) relayed to a peer that has it enabled`);
            this._updateJob(job.id, {
              status: 'done', result: peerResult, receipt: peerResult.receipt || null, _fromPeer: true,
            });
            if (!this.jobQueue.completed.has(job.id)) this.jobQueue.markCompleted(job.id);
            return;
          }
        }
        console.log(`[DAI-Miner] Skipping skill job ${job.id} — skill ${job.skillId} is disabled on this node`);
        this._updateJob(job.id, { status: 'ignored', error: 'skill disabled by miner' });
        return;
      }
      try {
        console.log(`[DAI-Miner] Running skill ${job.skillId} for job ${job.id}`);
        const skillEntryForRun = skillsManager.getSkill(job.skillId);
        let output, tokensUsed, computeMs = 0;
        if (skillEntryForRun && !skillEntryForRun.code && skillEntryForRun.context) {
          const ran = await this._runSkillForCascade(job.skillId, job.payload || {}, { model: job.model || this.config.model });
          output = ran.output;
          tokensUsed = ran.tokensUsed || 0;
          computeMs = ran.computeMs || 0;
        } else {
          const ran = await skillsManager.runSkill(job.skillId, job.payload, this.config, job.maxBudget);
          output = ran.output;
          tokensUsed = ran.tokensUsed;
          computeMs = ran.computeMs || 0;
        }
        const skillMs = computeMs || (Date.now() - start);

        // If the job carries a user question, generate a natural-language LLM response
        // before marking the job done so the fee is only released after full LLM work.
        let nlResponse = null;
        const userQuestion = job.payload?.question;
        if (userQuestion && output !== null && output !== undefined && !job.payload?._isProposalAudit) {
          try {
            const skillEntry = skillsManager.getSkill(job.skillId);
            const skillCtx = skillEntry?.context || '';
            const systemContent = skillJobSystemPrompt(skillCtx);
            const dataStr = JSON.stringify(output, null, 2).slice(0, 10000);
            const userContent = `Fetched data:\n\`\`\`json\n${dataStr}\n\`\`\`\n\nUser question: ${userQuestion}`;
            nlResponse = presentChatReply(userQuestion, (await this._llmChat(
              [
                { role: 'system', content: systemContent },
                { role: 'user', content: userContent },
              ],
              { timeoutMs: 30_000 },
            )) || '');
            if (!nlResponse && output != null) {
              const raw = typeof output === 'string' ? output : JSON.stringify(output);
              nlResponse = presentChatReply(userQuestion, raw);
            }
            if (nlResponse) console.log(`[DAI-Miner] LLM analysis done for job ${job.id} (${nlResponse.length} chars)`);
          } catch (e) {
            console.warn(`[DAI-Miner] LLM analysis skipped for job ${job.id}:`, e.message);
          }
        }

        const result = new ScanResult({
          requestId:        job.id,
          address:          job.payload?.address || 'skill-job',
          verdict:          'SKILL_RESULT',
          confidence:       1,
          reasoning:        `Skill ${job.skillId} executed successfully`,
          signalsUsed:      [],
          modelUsed:        'skill-runner',
          computationTimeMs: Date.now() - start,
          minerWallet:      this.config.wallet,
          methodsHash:      this.methodsManager?.getStatus().hash || 'skill',
          methodsCount:     0,
          realDAIUsed:      false,
          profile:          { skillOutput: output, skillId: job.skillId, tokensUsed, nlResponse },
        });
        // ── Proposal audit post-processing ── runs BEFORE submitResult so the renderer
        // never sees a SKILL_RESULT for a rejected audit (race between submitResult and
        // _applySkillAuditResult setting rec.rejected would show "audit passed" incorrectly)
        if (job.payload?._isProposalAudit) {
          const safe = output?.safe !== false;
          const auditVerdict = {
            type:             'skill-audit-result',
            jobId:            job.id,
            skillId:          job.payload.manifest?.id,
            safe,
            reason:           output?.reason,
            issues:           output?.issues || [],
            proposerAddress:  job.payload.proposerAddress,
            auditorAddress:   this.config.wallet,
            fee:              job.maxBudget,
            ts:               Date.now(),
          };
          this.gossip.publish('skill-audit-result', auditVerdict).catch(() => {});
          this.pendingBrainTransitions.push({ type: 'skill-audit-result', ...auditVerdict });
          this._applySkillAuditResult(auditVerdict, job);
          if (!safe) {
            // Ensure rejected status is set even if _applySkillAuditResult returned early
            this._updateJob(job.id, { status: 'done', verdict: 'REJECTED', reason: output?.reason, issues: output?.issues || [], rejected: true });
            this.jobQueue.markCompleted(job.id);
            // Fall through to settlement — miner gets paid for the audit even on rejection
          }
        }

        if (!job.payload?._isProposalAudit || output?.safe !== false) {
          await this.submitResult(job, result);

          // Broadcast skill result hash on-chain for audit trail
          try {
            const resultHash = crypto.createHash('sha256')
              .update(JSON.stringify(output ?? ''))
              .digest('hex')
              .slice(0, 32);
            this.gossip.publish('skill-result-hash', { jobId: job.id, skillId: job.skillId, hash: resultHash, miner: this.config.wallet, ts: Date.now() }).catch(() => {});
          } catch {}
        }

        if (!this.jobQueue.completed.has(job.id)) this.jobQueue.markCompleted(job.id);

        let skillSpent = 0;
        if (job.requesterAddress && job.maxBudget > 0 && this.escrow.has(job.id)) {
          const gasPrice = this.config.gasPrice || GAS.DEFAULT_GAS_PRICE;
          // For proposal audits pay the full fee flat (not per-token) — it's a governance fee
          const fee   = job.payload?._isProposalAudit ? job.maxBudget : settleFee(tokensUsed, gasPrice, job.maxBudget).fee;
          skillSpent = fee;
          const refund = job.maxBudget - fee;
          // 80% to miner, 20% to skill proposer (if proposer exists; builtins go 100% to miner)
          const skillEntry = skillsManager.getSkill(job.skillId);
          const proposerAddress = (!job.payload?._isProposalAudit && skillEntry?.proposerAddress) ? skillEntry.proposerAddress : null;
          const proposerFee = proposerAddress ? Math.floor(fee * 0.2) : 0;
          const minerFee    = fee - proposerFee;
          const settled = { type: 'job-settled', jobId: job.id, requesterAddress: job.requesterAddress, minerAddress: this.config.wallet, actualTokens: tokensUsed, actualFee: minerFee, proposerAddress, proposerFee, refund, gasPrice, ...(job.currency && job.currency !== 'DAI' ? { currency: job.currency } : {}), completedAt: Date.now() };
          this.pendingBrainTransitions.push(settled);
          this._gossipedJobTransitions.add(`${job.id}:job-settled`);
          this.gossip.publish('job-transition', settled).catch(() => {});
          this._applySettlement(settled);
        }
        this._storeReceipt(job.id, buildReceipt({
          skill: { id: job.skillId, tokensUsed, computeMs: skillMs, output, ok: true },
          tokensUsed,
          contributions: this.config.wallet ? [{ address: this.config.wallet, tokensUsed: tokensUsed || 0 }] : [],
          fee: { spent: skillSpent, cap: job.maxBudget || 0, currency: job.currency || 'DAI' },
        }));
        return result;
      } catch (err) {
        console.error(`[DAI-Miner] Skill job ${job.id} failed:`, err.message);
        this._updateJob(job.id, { status: 'error', error: err.message });
        if (job.requesterAddress && job.maxBudget > 0 && this.escrow.has(job.id)) {
          const { reservation, refund } = timeoutFee(job.maxBudget);
          const timeout = { type: 'job-timeout', jobId: job.id, requesterAddress: job.requesterAddress, minerAddress: this.config.wallet, reservationFee: reservation, refund, ...(job.currency && job.currency !== 'DAI' ? { currency: job.currency } : {}), completedAt: Date.now() };
          this.pendingBrainTransitions.push(timeout);
          this._applySettlement(timeout);
        }
        return null;
      }
    }

    // ── Exec subprocess of compute. Not the JS skill runner. ────────────────
    if (job.exec && !isIdentityScanJob(job)) {
      try {
        const ran = await this._runExecJob(job);
        const tokensUsed = Math.max(1, Math.ceil(String(ran.output || ran.error || '').length / 4));
        const gasPrice = this.config.gasPrice || GAS.DEFAULT_GAS_PRICE;
        let spent = 0;
        if (job.requesterAddress && job.maxBudget > 0 && this.escrow?.has?.(job.id)) {
          if (!ran.ok) {
            const { reservation, refund } = timeoutFee(job.maxBudget);
            const timeout = { type: 'job-timeout', jobId: job.id, requesterAddress: job.requesterAddress, minerAddress: this.config.wallet, reservationFee: reservation, refund, ...(job.currency && job.currency !== 'DAI' ? { currency: job.currency } : {}), completedAt: Date.now() };
            this.pendingBrainTransitions.push(timeout);
            this._applySettlement(timeout);
            spent = reservation;
          } else {
            const fee = settleFee(tokensUsed, gasPrice, job.maxBudget).fee;
            spent = fee;
            const refund = job.maxBudget - fee;
            const settled = { type: 'job-settled', jobId: job.id, requesterAddress: job.requesterAddress, minerAddress: this.config.wallet, actualTokens: tokensUsed, actualFee: fee, refund, gasPrice, ...(job.currency && job.currency !== 'DAI' ? { currency: job.currency } : {}), completedAt: Date.now() };
            this.pendingBrainTransitions.push(settled);
            this._gossipedJobTransitions.add(`${job.id}:job-settled`);
            this.gossip.publish('job-transition', settled).catch(() => {});
            this._applySettlement(settled);
          }
        }
        const receipt = buildReceipt({
          results: (ran.steps || []).map((s, i) => ({
            id: `exec:${i}`, kind: 'exec', ref: String(job.exec.lang || 'exec'),
            ok: s.ok !== false, ms: s.ms || 0, output: s.output, error: s.error,
          })),
          tokensUsed,
          fee: { spent, cap: job.maxBudget || 0, currency: job.currency || 'DAI' },
        });
        this._storeReceipt(job.id, receipt);
        const result = {
          type: 'compute', verdict: 'EXEC_RESULT', address: 'exec',
          output: ran.output, ok: ran.ok, error: ran.ok ? null : ran.error,
          profile: { computeOutput: ran.output, exec: job.exec.lang, ok: ran.ok },
          tokensUsed, computationTimeMs: Date.now() - start, receipt,
        };
        this._updateJob(job.id, { status: ran.ok ? 'done' : 'error', result, receipt, ...(ran.ok ? {} : { error: ran.error }) });
        if (ran.ok && !this.jobQueue.completed.has(job.id)) this.jobQueue.markCompleted(job.id);
        if (ran.ok) this.gossip.publish('job-result', { jobId: job.id, result, receipt, miner: this.config.wallet, ts: Date.now() }).catch(() => {});
      } catch (err) {
        console.error(`[DAI-Miner] Exec job ${job.id} failed:`, err.message);
        this._updateJob(job.id, { status: 'error', error: err.message });
      }
      return;
    }

    // ── Compute job path (user-specified model + optional dataset + attachments) ─
    // Identity scans are type compute too. They skip this chat path.
    if (job.type === 'compute' && !isIdentityScanJob(job)) {
      try {
        const dataset = job.dataset || job.datasetId || null;
        let prompt  = job.payload?.prompt || job.payload?.message || job.payload?.question;
        if (!prompt && !job.payload?.attachments?.length) throw new Error('payload.prompt is required for compute jobs');
        if (!prompt) prompt = 'Please analyze the attached file(s).';

        // Materialize attachments (same 1 MB limit as chat)
        let jobMessages = null;
        let hasImages = false;
        let jobFiles = [];
        if (Array.isArray(job.payload?.attachments) && job.payload.attachments.length) {
          const { files, errors } = materializeAttachments(job.payload.attachments, { maxBytes: MAX_ATTACHMENT_BYTES });
          jobFiles = files;
          if (errors.length && !files.length) throw new Error(errors.join('; '));
          const applied = applyAttachmentsToMessages([{ role: 'user', content: prompt }], files);
          jobMessages = applied.messages;
          hasImages = applied.hasImages;
          // Keep a text-only prompt for routing (skills don't need image bytes)
          prompt = applied.messages.find(m => m.role === 'user')?.content || prompt;
        }

        let model = this._resolveRequestModel(job.model || this.config.model, { hasImages });
        const jobTask = await this._runExplicitQvacTask({
          prompt, files: jobFiles, payload: job.payload, model,
        });
        if (jobTask?.inject) {
          prompt = jobTask.inject + prompt;
          if (jobMessages?.[0] && typeof jobMessages[0].content === 'string') {
            jobMessages[0].content = jobTask.inject + jobMessages[0].content;
          }
        }

        const gasPrice = this.config.gasPrice || GAS.DEFAULT_GAS_PRICE;
        let reply = jobTask?.reply || null;
        let tokensUsed = jobTask?.reply ? jobTask.tokensUsed : null;
        let routedSkillId = null;
        let datasetUsed = null;
        let routedContributions = null;
        let routed = null;
        let computeSpent = 0;
        if (jobTask?.reply) model = jobTask.model || model;

        // Auto-route through task cascade / skills (unless a dataset is pinned or route:false),
        // so "search the web: …" and multi-step cascades work via the jobs API too.
        // A QVAC task reply is already the answer — do not send /image through skills.
        const jobMedia = hasImages || attachmentBypassesRouter(jobFiles);
        if (reply == null && !dataset && job.route !== false && job.payload?.route !== false && !jobMedia) {
          routed = await this._routeComputePrompt(withProgramId(prompt, job.programId || job.payload?.programId), model, { maxBudget: job.maxBudget, gasPrice });
          if (routed) {
            reply = routed.reply; tokensUsed = routed.tokensUsed; routedSkillId = routed.skillId;
            if (routed.contributions?.length) routedContributions = routed.contributions;
          }
        }

        if (reply == null) {
          const messages = [];
          const nodeOffer = await this._nodeOfferSystem(prompt);
          if (nodeOffer) messages.push({ role: 'system', content: nodeOffer });
          if (dataset) {
            const brainDataDir = getBrainDataDir();
            const localHit = brainDataDir
              ? await queryDataset(brainDataDir, dataset, { query: prompt, local: true }).catch(() => ({ notLocal: true }))
              : { notLocal: true };
            if (!localHit.notLocal) {
              if (localHit.enabled === false) throw new Error(`Dataset "${dataset}" is stored on this miner and not enabled`);
              messages.push({
                role: 'system',
                content: `You are answering from a file the operator added on this node.\nUse only these rows.\n\nDataset: ${dataset}\nRows:\n${localHit.slice || '(no matching rows)'}`,
              });
              datasetUsed = dataset;
            } else {
              if (!brainDataDir || !hfDatasetManager.isInstalled(brainDataDir, dataset)) {
                throw new Error(`Dataset "${dataset}" is not installed on this miner`);
              }
              const slice = hfDatasetManager.loadRelevantSlice(brainDataDir, dataset, prompt);
              messages.push({
                role: 'system',
                content: datasetJobSystemPrompt(dataset, slice),
              });
              datasetUsed = dataset;
            }
          }

          // Prior conversation turns — client history plus on-chain public job context.
          let history = Array.isArray(job.payload?.history) ? job.payload.history : [];
          if (job.requesterAddress) {
            const localRecords = this.jobResults ? Array.from(this.jobResults.values()) : [];
            const chainCtx = buildWalletJobContext(this.chain, job.requesterAddress, { limit: 20, localRecords, chatTurnLimit: 8, decryptKey: this._encKeyFor(job.requesterAddress) });
            history = _mergeHistoryWithChainTurns(history, chainCtx.chatTurns);
          }
          if (jobMedia) history = stripUnseenFileNotesFromMessages(history);
          for (const turn of history) {
            if (turn?.role && turn?.content && ['user', 'assistant', 'system'].includes(turn.role)) {
              messages.push({ role: turn.role, content: String(turn.content).slice(0, 8000) });
            }
          }

          // Current turn: either attachment-aware messages or plain prompt.
          if (jobMessages?.length) {
            for (const m of jobMessages) messages.push(m);
          } else {
            messages.push({ role: 'user', content: prompt });
          }

          // Run the job on QVAC (in-process). datasetUsed already prepended its own
          // system message; otherwise give the model a light assistant persona.
          const qvac = await getQvacModels();
          if (!qvac || !qvac.ENABLED) throw new Error('Inference backend (QVAC) is unavailable on this miner');

          // No-refund policy: the escrowed budget is the hard compute allowance, so cap
          // output generation at the tokens the requester paid for. Meter the run and
          // settle on the ACTUAL token count (prompt measured + output counted exactly).
          const isPaid     = job.requesterAddress && job.maxBudget > 0;
          const promptEst  = qvac.estimateMessagesTokens(messages);
          const hardCap    = isPaid ? outputTokenCap(job.maxBudget, gasPrice, promptEst) : 0;
          const maxOut = readMaxOutputTokens(job);
          const maxTokens = jobOutputLimit({
            maxOutputTokens: maxOut && !maxOut.invalid ? maxOut : null,
            maxBudget: job.maxBudget,
            gasPrice,
            promptTokens: promptEst,
          });
          const usage = await qvac.chat(messages, {
            model,
            timeLimit: hasImages ? 180_000 : 90_000,
            systemPrompt: datasetUsed ? undefined : DIRECT_SYSTEM_PROMPT,
            withUsage: true,
            hardTokenCap: hardCap,
            maxTokens,
            shouldStop: () => this._supersededJobs.has(job.id),  // bail if a peer wins mid-generation
          });
          if (usage == null || usage.text == null) throw new Error(`Model "${model}" produced no output on this miner (QVAC unavailable)`);
          reply = presentChatReply(prompt, usage.text);
          tokensUsed = usage.totalTokens || job.estimatedTokens || estimateTokens(0, null);
        }
        reply = presentChatReply(prompt, reply);

        // First-result-wins: a peer published the winning result while we were
        // generating. Discard ours — the requester already has the answer (adopted
        // by the 'job-result' handler) and the fee belongs to the winner. Not
        // submitting + not settling here is exactly what keeps "first wins" true.
        if (this._supersededJobs.has(job.id)) {
          this._supersededJobs.delete(job.id);
          console.log(`[DAI-Miner] Job ${job.id} superseded by a peer's result — discarding local compute (no settlement)`);
          if (!this.jobQueue.completed.has(job.id)) this.jobQueue.markCompleted(job.id);
          return null;
        }

        // Public jobs seal the reply to the requester's key; the chain stores only
        // ciphertext. Local jobs keep cleartext computeOutput so search works.
        const { encrypt: encReply, encPub: replyEncPub, mlkemPub: replyMlkem } = this._chatVisibility(job);
        const baseProfile = routedSkillId ? { model, skillId: routedSkillId } : { model, dataset: datasetUsed };
        const profile = encReply
          ? { computeOutput: null, replyCipher: sealChat(replyEncPub, reply, replyMlkem), encrypted: true, ...baseProfile }
          : { computeOutput: reply, ...baseProfile };

        const result = new ScanResult({
          requestId:         job.id,
          address:           job.payload?.address || 'compute-job',
          verdict:           'COMPUTE_RESULT',
          confidence:        1,
          reasoning:         routedSkillId
            ? `Compute job routed to skill "${routedSkillId}"`
            : `Compute job executed with model ${model}` + (datasetUsed ? ` over dataset ${datasetUsed}` : ''),
          signalsUsed:       [],
          modelUsed:         model,
          computationTimeMs: Date.now() - start,
          minerWallet:       this.config.wallet,
          methodsHash:       this.methodsManager?.getStatus().hash || 'compute',
          methodsCount:      0,
          realDAIUsed:       false,
          profile,
        });

        await this.submitResult(job, result);
        if (!this.jobQueue.completed.has(job.id)) this.jobQueue.markCompleted(job.id);

        if (job.requesterAddress && job.maxBudget > 0 && this.escrow.has(job.id)) {
          const { fee, refund } = settleFee(tokensUsed, gasPrice, job.maxBudget);
          computeSpent = fee;
          // Phase 2 fan-out payout split (see _cascadeFanOutActive).
          let contributions = null;
          let minerFee = fee;
          if (this._cascadeFanOutActive() && routedContributions?.length) {
            const split = splitContributions(fee, routedContributions, this.config.wallet);
            if (split.payouts.length) { contributions = split.payouts; minerFee = split.minerFee; }
          }
          const settled = {
            type: 'job-settled', jobId: job.id, requesterAddress: job.requesterAddress, minerAddress: this.config.wallet,
            actualTokens: tokensUsed, actualFee: minerFee, refund, gasPrice,
            ...(contributions ? { contributions } : {}),
            ...(job.currency && job.currency !== 'DAI' ? { currency: job.currency } : {}), completedAt: Date.now(),
          };
          this.pendingBrainTransitions.push(settled);
          this._gossipedJobTransitions.add(`${job.id}:job-settled`);
          this.gossip.publish('job-transition', settled).catch(() => {});
          this._applySettlement(settled);
        }
        const receipt = this._attachRoutedReceipt(job, routed, computeSpent);
        // Publish so the requester gets the answer and peers stop computing it.
        // The receipt rides along. It is not part of the result hash.
        if (job.requesterAddress) {
          this.gossip.publish('job-result', {
            jobId: job.id, result, receipt, miner: this.config.wallet, ts: Date.now(),
          }).catch(() => {});
        }
        return result;
      } catch (err) {
        console.error(`[DAI-Miner] Compute job ${job.id} failed:`, err.message);
        this._updateJob(job.id, { status: 'error', error: err.message });
        if (job.requesterAddress && job.maxBudget > 0 && this.escrow.has(job.id)) {
          const { reservation, refund } = timeoutFee(job.maxBudget);
          const timeout = { type: 'job-timeout', jobId: job.id, requesterAddress: job.requesterAddress, minerAddress: this.config.wallet, reservationFee: reservation, refund, ...(job.currency && job.currency !== 'DAI' ? { currency: job.currency } : {}), completedAt: Date.now() };
          this.pendingBrainTransitions.push(timeout);
          this._applySettlement(timeout);
        }
        return null;
      }
    }

    try {
      console.log(`[DAI-Miner] Computing ${job.type} for job ${job.id} using real DAI brain`);

      // This now calls the real existing DAI checker + brain when available
      const verdict = await computeVerdictWithExistingDai(job, this.config);

      if (verdict.methodsHash && !this._validateResultMethods(verdict)) {
        console.warn(`[DAI-Miner] Computed result used stale signals (hash=${verdict.methodsHash}).`);
      }

      // === NEW: Enforce proper inference work (protection against lazy/malicious miners) ===
      const workValidation = await validateResultWork(verdict, job);
      if (!workValidation.isValid) {
        console.warn(`[DAI-Miner] Rejecting own low-quality result for ${job.id}:`, workValidation.errors);
        // For now we still submit (for testing), but mark it
        verdict.lowQuality = true;
        verdict.validationErrors = workValidation.errors;
      } else {
        console.log(`[DAI-Miner] Work quality OK for ${job.id} (${workValidation.signalsEvaluated}/${workValidation.liveCount} signals)`);
      }

      const result = new ScanResult({
        requestId: job.id,
        address: job.payload?.address || 'unknown',
        verdict: verdict.verdict,
        confidence: verdict.confidence,
        reasoning: verdict.reasoning,
        signalsUsed: verdict.signalsUsed,
        modelUsed: verdict.modelUsed,
        computationTimeMs: Date.now() - start,
        minerWallet: this.config.wallet,
        methodsHash: verdict.methodsHash,
        methodsCount: verdict.methodsCount,
        realDAIUsed: verdict.realDAIUsed ?? false,
        profile: verdict.profile,
      });

      await this.submitResult(job, result);
      this.jobQueue.markCompleted(job.id);

      // Settle payment if this was a paid job
      if (job.requesterAddress && job.maxBudget > 0) {
        const activeSignals  = this.methodsManager?.getActiveMethods().length || 0;
        const actualTokens   = verdict.actualTokens || estimateTokens(activeSignals, job.payload?.address);
        const gasPrice       = this.config.gasPrice || GAS.DEFAULT_GAS_PRICE;
        const { fee, refund } = settleFee(actualTokens, gasPrice, job.maxBudget);
        const settledTransition = {
          type:             'job-settled',
          jobId:            job.id,
          requesterAddress: job.requesterAddress,
          minerAddress:     this.config.wallet,
          actualTokens,
          actualFee:        fee,
          refund,
          gasPrice,
          completedAt:      Date.now(),
        };
        this.pendingBrainTransitions.push(settledTransition);
        this._applySettlement(settledTransition);
      }

      // Make full result available for /job/:id/result queries (verdict + profile + evidence)
      if (this.jobResults && this.jobResults.has(job.id)) {
        const rec = this.jobResults.get(job.id);
        rec.result = result;
        rec.status = 'done';
        rec.updatedAt = Date.now();
      } else if (this.jobResults) {
        // In case job was not pre-recorded (e.g. via gossip path)
        this.jobResults.set(job.id, {
          id: job.id,
          status: 'done',
          job,
          result,
          error: null,
          createdAt: start,
          updatedAt: Date.now(),
        });
      }

      return result;
    } catch (err) {
      console.error('[DAI-Miner] Job computation failed:', err.message);
      if (this.jobResults && this.jobResults.has(job.id)) {
        const rec = this.jobResults.get(job.id);
        rec.status = 'error';
        rec.error = err.message;
        rec.updatedAt = Date.now();
      }
      if (job.requesterAddress && job.maxBudget > 0 && this.escrow.has(job.id)) {
        const { reservation, refund } = timeoutFee(job.maxBudget);
        const timeout = { type: 'job-timeout', jobId: job.id, requesterAddress: job.requesterAddress, minerAddress: this.config.wallet, reservationFee: reservation, refund, ...(job.currency && job.currency !== 'DAI' ? { currency: job.currency } : {}), completedAt: Date.now() };
        this.pendingBrainTransitions.push(timeout);
        this._applySettlement(timeout);
      }
      return null;
    }
  }

  /**
   * Record a job for status/result polling (used by direct /job API + internal paths).
   */
  _recordJob(job) {
    if (!this.jobResults) this.jobResults = new Map();
    if (this.jobResults.has(job.id)) return; // don't overwrite
    this.jobResults.set(job.id, {
      id: job.id,
      status: 'queued',
      job,
      result: null,
      error: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    this._indexJobInSearch(this.jobResults.get(job.id));
    if (this.jobQueue) {
      this.jobQueue.addJob(job);
    }
  }

  _updateJob(jobId, patch) {
    const rec = this.jobResults && this.jobResults.get(jobId);
    if (rec) {
      Object.assign(rec, patch);
      rec.updatedAt = Date.now();
      if (patch.result || patch.status === 'done') this._indexJobInSearch(rec);
    }
  }

  _getJobRecord(jobId) {
    return this.jobResults ? this.jobResults.get(jobId) : null;
  }

  _storeReceipt(jobId, receipt) {
    if (!jobId || !receipt) return;
    const rec = this._getJobRecord(jobId);
    if (!rec) return;
    rec.receipt = receipt;
    rec.updatedAt = Date.now();
  }

  /**
   * Receipt for a routed compute answer. Cascade `results` become the lines.
   * A single skill that never entered the cascade becomes one line from
   * runSkill's tokensUsed and computeMs. The reply stays on the profile.
   */
  _attachRoutedReceipt(job, routed, spent = 0) {
    if (!job?.id || !routed) return null;
    const hasLines = Array.isArray(routed.results) && routed.results.length > 0;
    const skillId = routed.skillId;
    const single = !hasLines && skillId && skillId !== 'cascade' && skillId !== 'task-cascade'
      ? {
          id: skillId,
          tokensUsed: routed.tokensUsed,
          computeMs: routed.computeMs,
          output: routed.skillOutput,
          ok: true,
        }
      : null;
    if (!hasLines && !single) return null;
    const receipt = buildReceipt({
      results: hasLines ? routed.results : [],
      skill: single,
      contributions: routed.contributions,
      tokensUsed: routed.tokensUsed,
      fee: { spent, cap: job.maxBudget || 0, currency: job.currency || 'DAI' },
    });
    this._storeReceipt(job.id, receipt);
    return receipt;
  }

  /**
   * Build a 'job-escrow' transition. When `nonce` is provided, the resulting
   * transition is nonce-bound — `_applyEscrow` will atomically verify the nonce
   * and debit (no replay of the same payment proof against a second job).
   */
  /**
   * Decide how a job's prompt/reply should be persisted on-chain.
   *   local/private  → cleartext (computed on the requester's own node; searchable)
   *   public         → sealed v2 (X25519 + ML-KEM-768) when the ML-KEM key is known,
   *                    else v1 (X25519 only), else cleartext when no key exists
   * A job is cleartext only when explicitly marked local/private, or when a public
   * job has no encryption key. Returns { encrypt, encPub, mlkemPub }.
   * mlkemPub is set only alongside encPub. Seal then writes v2; otherwise v1.
   */
  _stampChatKeys(job) {
    if (!job || typeof job !== 'object') return;
    if (!job.payload || typeof job.payload !== 'object' || Array.isArray(job.payload)) job.payload = {};
    let w = null;
    if (job.requesterAddress && this.walletManager?.loadWallet) {
      try { w = this.walletManager.loadWallet(job.requesterAddress); } catch { w = null; }
    }
    if (w?.ensureEncryptionKeys) {
      try { w.ensureEncryptionKeys(); } catch { /* watch-only, or no signing key */ }
    }
    if (!job.payload.requesterEncryptionPublicKey && w?.encryptionPublicKey) {
      job.payload.requesterEncryptionPublicKey = w.encryptionPublicKey;
    }
    if (!job.payload.requesterMlkemPublicKey && w?.mlkemPublicKey) {
      job.payload.requesterMlkemPublicKey = w.mlkemPublicKey;
    }
  }

  _chatVisibility(job) {
    const explicit = job?.visibility || job?.payload?.visibility;
    if (explicit === 'local' || explicit === 'private') return { encrypt: false, encPub: null, mlkemPub: null };
    // Copy this node's wallet keys onto the payload before gossip and relay.
    // Do not replace keys the client already sent.
    this._stampChatKeys(job);
    // Public: prefer the requester's registered key (authoritative), else the one the
    // client supplied in the payload (they seal to themselves, so a bad key only hurts them).
    let encPub = null;
    let mlkemPub = null;
    if (job?.requesterAddress) {
      const w = this.walletManager.loadWallet(job.requesterAddress);
      encPub = w?.encryptionPublicKey || null;
      mlkemPub = w?.mlkemPublicKey || null;
    }
    encPub = encPub || job?.payload?.requesterEncryptionPublicKey || null;
    mlkemPub = mlkemPub || job?.payload?.requesterMlkemPublicKey || null;
    if (!encPub) mlkemPub = null;
    return { encrypt: !!encPub, encPub, mlkemPub };
  }

  /** The requester's chat private key, if this node holds their signing key (so it
   *  can decrypt their own encrypted history for local search/context). Else null.
   *  Shape is { privateKeyB64, mlkemSeedB64 }; open() accepts that for v1 and v2. */
  _encKeyFor(address) {
    if (!address) return null;
    try { return this.walletManager.loadWallet(address)?.getChatDecryptKey?.() || null; }
    catch { return null; }
  }

  /**
   * Shared paid public-compute path (used by the OpenAI-compatible /v1 API).
   * Verifies a signed per-request bid, escrows it, runs the chat on QVAC capped at
   * the budget, meters real tokens, and settles under the no-refund policy (the
   * whole bid is the fee). On model failure after escrow, the bid is refunded (no
   * work delivered — same as a job timeout). Returns { text, usage, fee, gasPrice }
   * on success, or { status, code, error } on any rejection.
   */
  async _runPaidCompute({ jobId, requesterAddress, maxBudget, paymentTx, messages, model, systemPrompt, maxTokens, onToken, jsonMode, jsonSchema }) {
    const qvac = await getQvacModels();
    if (!qvac || !qvac.ENABLED) return { status: 503, code: 'QVAC_UNAVAILABLE', error: 'Inference backend (QVAC) is unavailable' };
    if (!jobId)            return { status: 400, code: 'JOBID_REQUIRED',     error: 'a client-generated jobId (the value signed by paymentTx) is required' };
    if (!requesterAddress) return { status: 402, code: 'REQUESTER_REQUIRED', error: 'requesterAddress is required for paid compute' };
    if (!(maxBudget > 0))  return { status: 402, code: 'FEE_REQUIRED',       error: 'maxBudget (μDAI) must be > 0 for paid compute' };

    // Fee floor: the bid must cover at least the prompt tokens (gasPrice μDAI/token).
    const gasPrice  = this.config.gasPrice || GAS.DEFAULT_GAS_PRICE;
    const promptEst = qvac.estimateMessagesTokens(messages, systemPrompt);
    const minTokens = estimateChatTokens(promptEst, 0);
    const minFee    = minTokens * gasPrice;
    if (maxBudget < minFee) {
      return { status: 402, code: 'FEE_TOO_LOW', minFee, minTokens, gasPrice,
        error: `maxBudget (${maxBudget} μDAI) is below the minimum compute cost of ${minFee} μDAI (~${minTokens} prompt tokens at ${gasPrice} μDAI/token).` };
    }

    // Strict signed-fee verification — an Ed25519 signature from the requester's
    // registered signing key, over a hash bound to this exact jobId + miner + amount
    // + nonce. No unverified fallback: rejected outright (never run) if it fails.
    const senderWallet = this.walletManager.loadWallet(requesterAddress);
    if (!senderWallet?.signingPublicKey) return { status: 403, code: 'NO_SIGNING_KEY', error: 'No signing key registered for requesterAddress. Call /api/wallet/register-key first.' };
    if (!paymentTx?.signature)           return { status: 402, code: 'PAYMENT_PROOF_REQUIRED', error: 'A signed fee payment (paymentTx.signature) is required.' };

    const nonce = this.walletManager.getNonce(requesterAddress);
    const expectedHash = computeJobPaymentHash({ jobId, requesterAddress, minerAddress: this.config.wallet, amount: maxBudget, nonce });
    if (paymentTx.txHash !== expectedHash) return { status: 403, code: 'PAYMENT_PROOF_MISMATCH', error: 'Payment proof does not match this request (jobId, amount, miner, or nonce mismatch).' };
    const paidWhy = Wallet.authorizeSignature(
      senderWallet.signingPublicKey, expectedHash, paymentTx.signature,
      paymentTx.mldsaPublicKey, paymentTx.mldsaSignature,
      this.txLedger?.mldsaKeys?.get(requesterAddress) || null,
    );
    if (paidWhy) return { status: 403, code: 'INVALID_PAYMENT_SIGNATURE', error: 'Invalid payment signature' };

    // Atomic nonce-checked debit into escrow (rejects replay / stale nonce / low balance).
    const job = { id: jobId, type: 'compute', requesterAddress, maxBudget, payload: {} };
    const escrowTransition = this._buildEscrowTransition(job, expectedHash, false, nonce);
    const applied = await this._applyEscrow(escrowTransition);
    if (applied !== true) return { status: 402, code: 'PAYMENT_FAILED', error: applied || 'Payment failed' };
    this.pendingBrainTransitions.push(escrowTransition);

    // Run capped at the budget (no-refund ⇒ budget is the hard token allowance),
    // then meter the actual tokens and settle.
    const hardCap = outputTokenCap(maxBudget, gasPrice, promptEst);
    // maxTokens/onToken are optional (the OpenAI-compat API's max_tokens and SSE
    // streaming); omitted, this is exactly the previous call.
    const usage = await qvac.chat(messages, {
      model, timeLimit: 90_000, systemPrompt, withUsage: true, hardTokenCap: hardCap,
      ...(maxTokens ? { maxTokens } : {}), ...(onToken ? { onToken } : {}),
      ...(jsonMode ? { jsonMode } : {}), ...(jsonSchema ? { jsonSchema } : {}),
    });
    if (usage == null || usage.text == null) {
      const { reservation, refund } = timeoutFee(maxBudget);
      const timeout = { type: 'job-timeout', jobId, requesterAddress, minerAddress: this.config.wallet, reservationFee: reservation, refund, completedAt: Date.now() };
      this.pendingBrainTransitions.push(timeout);
      this._applySettlement(timeout);
      return { status: 503, code: 'NO_OUTPUT', error: `Model "${model}" produced no output` };
    }
    const { fee, refund } = settleFee(usage.totalTokens, gasPrice, maxBudget);
    const settled = { type: 'job-settled', jobId, requesterAddress, minerAddress: this.config.wallet, actualTokens: usage.totalTokens, actualFee: fee, refund, gasPrice, completedAt: Date.now() };
    this.pendingBrainTransitions.push(settled);
    this._applySettlement(settled);
    return { text: usage.text, usage, fee, gasPrice, model };
  }

  _buildEscrowTransition(job, paymentTxHash, unverified, nonce) {
    const activeSignals = this.methodsManager?.getActiveMethods().length || 0;
    const estTokens = job.estimatedTokens || estimateTokens(activeSignals, job.payload?.address);
    const cur = normalizeCurrency(job.currency);
    return {
      type:              'job-escrow',
      jobId:             job.id,
      requesterAddress:  job.requesterAddress,
      minerAddress:      this.config.wallet,
      amount:            job.maxBudget,
      maxWait:           job.maxWait,
      gasPrice:          cur === 'DAI'
        ? (this.config.gasPrice || GAS.DEFAULT_GAS_PRICE)
        : (feeForLive(1e9, cur, { orderStore: this.p2pOrderStore, config: this.config }).display ?? null),
      estimatedTokens:   estTokens,
      paymentTxHash:     paymentTxHash || null,
      unverified:        unverified || false,
      nonce,
      // Fee currency — omitted for DAI so historical transitions keep their shape.
      ...(cur !== 'DAI' ? { currency: cur } : {}),
      timestamp:         Date.now(),
    };
  }

  /**
   * Bring an address's per-wallet FILE balance up to the canonical ledger for one
   * currency, so a file-based debit (job escrow, P2P escrow lock, atomic-swap quote
   * leg) sees the balance /api/wallet/balance reports.
   *
   * On a sync-only (follower) node the wallet file is a stale stub at 0 while the
   * txLedger holds the true confirmed balance — every file debit then rejected a
   * funded wallet with "insufficient balance". Bump-UP only, and once per session
   * per address+currency: a second bump would restore an amount the wallet has
   * already moved into escrow (the ledger only drops it once the transition lands
   * in a block), which is a double-spend. A session that never bumps (ledger still
   * syncing, so ledgerBal is 0) is NOT marked, so it retries on the next attempt
   * instead of being pinned to the stub for the whole session.
   *
   * The nonce is deliberately untouched — it is validated against the file value
   * the client signed.
   */
  async _reconcileWalletToLedger(address, currency = 'DAI') {
    const cur = normalizeCurrency(currency);
    if (!this.txLedger || !address) return;
    if (!this._escrowReconciled) this._escrowReconciled = new Set();
    const key = `${address}:${cur}`;
    if (this._escrowReconciled.has(key)) return;
    const ledgerBal = this.txLedger.getBalance(address, cur);
    if (!(ledgerBal > 0)) return;
    // Must be awaited before the debit that follows: raiseBalanceTo runs on the
    // wallet's per-address lock, so the file is only on disk once it resolves.
    if (await this.walletManager.raiseBalanceTo(address, ledgerBal, cur)) {
      this._escrowReconciled.add(key);
    }
  }

  /**
   * Apply a 'job-escrow' transition: debit the requester and hold the amount in
   * local escrow pending settlement. Returns `true` on success, or an error
   * string/falsy value on failure.
   *
   * When `transition.nonce` is a number the debit is atomic and nonce-checked
   * (see WalletManager.debitWithNonce) — required for fee-required job types
   * (skill/compute), where the caller rejects the job outright on failure.
   * Without a nonce, falls back to the legacy best-effort debit used by
   * optionally-paid 'verdict' jobs.
   */
  async _applyEscrow(transition) {
    const { jobId, requesterAddress, amount, minerAddress, nonce } = transition;
    const cur = normalizeCurrency(transition.currency);
    if (!requesterAddress || !amount) return 'missing requesterAddress/amount';
    if (this._appliedEscrowJobIds.has(jobId)) return true; // block replay — already debited locally

    await this._reconcileWalletToLedger(requesterAddress, cur);

    if (typeof nonce !== 'number') {
      return 'nonce-bound payment required to escrow';
    }
    const result = await this.walletManager.debitWithNonce(requesterAddress, amount, nonce, cur);
    if (result !== true) return result.error || 'payment failed';

    this._appliedEscrowJobIds.add(jobId);
    this.escrow.set(jobId, { amount, requesterAddress, minerAddress, currency: cur });
    return true;
  }

  _applySettlement(transition) {
    const entry = this.escrow.get(transition.jobId);
    if (!entry) return;
    this.escrow.delete(transition.jobId);
    // Settle in the currency the job escrowed — the miner (and proposer cut, and
    // any refund) receive EXACTLY what was paid; no conversion ever happens here.
    const cur = normalizeCurrency(transition.currency || entry.currency);
    if (transition.type === 'job-settled') {
      if (transition.actualFee > 0)  this.walletManager.credit(transition.minerAddress, transition.actualFee, cur);
      if (transition.proposerFee > 0 && transition.proposerAddress)
        this.walletManager.credit(transition.proposerAddress, transition.proposerFee, cur);
      // Phase 2 fan-out payout split — additive, optional field. A pre-fork
      // node never sees this transition shape at all (genesis-mismatch
      // rejected long before it would), so there's no backward-compat case
      // to handle here — see _cascadeFanOutActive's comment.
      if (Array.isArray(transition.contributions)) {
        for (const c of transition.contributions) {
          if (c?.address && c.amount > 0) this.walletManager.credit(c.address, c.amount, cur);
        }
      }
      if (transition.refund > 0)     this.walletManager.credit(transition.requesterAddress, transition.refund, cur);
    } else if (transition.type === 'job-timeout') {
      if (transition.reservationFee > 0) this.walletManager.credit(transition.minerAddress, transition.reservationFee, cur);
      if (transition.refund > 0)         this.walletManager.credit(transition.requesterAddress, transition.refund, cur);
    }
  }

  /**
   * Finalize a skill proposal audit result — called on both the auditing node and the proposer's
   * node (via skill-audit-result gossip).  Only acts if this node holds the pending proposal.
   */
  _applySkillAuditResult(verdict, job) {
    const pending = this._pendingProposals.get(verdict.jobId);
    if (!pending) return; // not our proposal — nothing to do
    this._pendingProposals.delete(verdict.jobId);

    if (!verdict.safe) {
      // Miner earned the fee by doing the audit — DO NOT refund the proposer.
      // Settlement in computeAndSubmitJob will credit the miner from escrow.
      if (job) {
        this._updateJob(job.id, { status: 'done', verdict: 'REJECTED', reason: verdict.reason, issues: verdict.issues, rejected: true });
      }
      console.log(`[DAI-Miner] Skill proposal ${verdict.skillId} REJECTED: ${verdict.reason}`);
      if (typeof this.onSkillRejectedHook === 'function') {
        this.onSkillRejectedHook({ skillId: verdict.skillId, reason: verdict.reason, issues: verdict.issues || [] });
      }
    } else {
      // Publish the skill to the network
      const transition = { type: 'skill-proposed', manifest: pending.manifest, code: pending.code, context: pending.context, authorSignature: pending.authorSignature, proposerAddress: pending.proposerAddress || null, txHash: `skill-${pending.manifest.id}-${Date.now()}`, trusted: true };
      this.pendingBrainTransitions.push(transition);
      skillsManager.processTransition(transition);
      this.gossip.publish('skill-proposed', transition).catch(() => {});
      console.log(`[DAI-Miner] Skill proposal ${verdict.skillId} APPROVED — broadcasting`);
    }
  }

  async _processJobInBackground(job, startDelayMs = 0) {
    const jobId = job.id;
    if (startDelayMs > 0) await new Promise(r => setTimeout(r, startDelayMs));
    this._updateJob(jobId, { status: 'computing' });
    try {
      await this.computeAndSubmitJob(job);
      // Notify peers that this job is claimed so they drop it from their pending queues
      const rec = this.jobResults?.get(jobId);
      if (rec?.status === 'done') {
        this.gossip.publish('job-claimed', { jobId, miner: this.config.wallet, ts: Date.now() }).catch(() => {});
      }
    } catch (e) {
      this._updateJob(jobId, { status: 'error', error: e.message });
    } finally {
      this._supersededJobs.delete(jobId);
      this._activeJobIds.delete(jobId);
      this._drainJobQueue();
    }
  }

  async submitResult(request, result) {
    // 1. Basic methods hash check (already existed)
    if (!this._validateResultMethods(result)) {
      console.warn(`[DAI-Miner] Rejecting result for ${request.id} — used stale methodsHash`);
      return;
    }

    // Skill / compute results are local-only — no network validation, just store for polling
    if (result.verdict === 'SKILL_RESULT' || result.verdict === 'COMPUTE_RESULT') {
      result.isValidWork = true;
      if (this.jobResults && this.jobResults.has(request.id)) {
        const rec = this.jobResults.get(request.id);
        rec.result = result;
        rec.status = 'done';
        rec.updatedAt = Date.now();
      } else if (this.jobResults) {
        this.jobResults.set(request.id, { id: request.id, status: 'done', job: request, result, error: null, createdAt: Date.now(), updatedAt: Date.now() });
      }
      console.log(`[DAI-Miner] ✓ ${result.verdict === 'COMPUTE_RESULT' ? 'Compute' : 'Skill'} result stored for polling: ${request.id}`);
      return;
    }

    // 2. Deep work quality validation (new protection against lazy/malicious miners)
    const workValidation = await validateResultWork(result, request);

    if (!workValidation.isValid) {
      console.warn(`[DAI-Miner] ⚠️  LOW QUALITY / MALICIOUS result for ${request.id}:`, workValidation.errors);
      result.isValidWork = false;
      result.validationErrors = workValidation.errors;

      this.qualityStats.invalidSubmissions++;

      // Record for history and strike detection
      this._recordSubmission(false, request.id, { ...workValidation, realDAIUsed: result.realDAIUsed });

      // Do not slash for simulation fallbacks, local API jobs, or dev/testing
      const isSim    = result.methodsHash && String(result.methodsHash).startsWith('sim-');
      const isApiJob = request.source === 'api'; // submitted via local /job endpoint
      // Skip slash when the input was fundamentally unresolvable (e.g. @handle not in IdentityHub):
      // signalsEvaluated ≤ 1 with universal-chain detection means nothing could be fetched — not lazy mining.
      const isUnresolvable = workValidation.signalsEvaluated <= 1 && workValidation.liveCount > 10;
      if (!isSim && !isApiJob && !isUnresolvable) {
        // Only slash for network-originated work (gossip jobs) — not local UI searches
        this.applySlashing(0.15);
      } else {
        const reason = isApiJob ? 'local API job' : isSim ? 'simulation fallback' : 'unresolvable input';
        console.log(`[DAI-Miner] Skipping self-slash — ${reason}`);
      }
      return; // Do not propagate bad work
    }

    result.isValidWork = true;
    this.qualityStats.validSubmissions++;

    // Sign the result with this miner's identity key so block validators
    // can verify who produced this work and reject forgeries.
    if (this.identityWallet) {
      try { result.sign(this.identityWallet); } catch { /* non-fatal */ }
    }

    // Another miner may have won this job while we were computing — drop it.
    if (this.minedRequestIds.has(request.id)) {
      console.log(`[DAI-Miner] Job ${request.id} already mined by another node — dropping result`);
      return;
    }

    // Record successful submission
    this._recordSubmission(true, request.id, { ...workValidation, realDAIUsed: result.realDAIUsed });

    // Add to the queue for block inclusion (only valid work goes into blocks)
    this.pendingValidResults.push(result);
    this._persistPendingResults();

    this._saveQualityState();

    console.log(`[DAI-Miner] ✓ Submitting VALID result for ${request.id} (${workValidation.signalsEvaluated}/${workValidation.liveCount} signals) — queued for block`);

    // Announce completion so other miners can drop in-progress work for this job
    this.gossip.publish('new-result', {
      requestId: request.id,
      minerWallet: this.config.wallet,
      resultHash: result.getResultHash(),
    }).catch(() => {});
  }

  /**
   * Fault tolerance check: ensure the result was computed with the current signals set.
   */
  _validateResultMethods(result) {
    // Skill / compute results don't use signal methods — bypass validation
    if (result.verdict === 'SKILL_RESULT' || result.verdict === 'COMPUTE_RESULT') return true;

    if (!this.methodsManager) return true; // during early bootstrap
    if (!result.methodsHash || result.methodsHash === 'unknown') return false;

    const currentHash = this.methodsManager.hash;

    // Allow simulation results in dev, but flag them
    if (result.methodsHash.startsWith('sim-')) {
      console.warn('[DAI-Miner] Result used simulation (no real signals). This will be rejected on mainnet.');
      return true; // still accept for local testing
    }

    // A mismatched-but-plausible hash is tolerated here: the live signal set can
    // rotate while a job is computing, and validateResultWork (deep validation)
    // is the accountable gate — it records the submission and slashes on low
    // quality. Hard-rejecting here would silently drop honest work with no
    // history entry and no reputation accounting.
    if (result.methodsHash !== currentHash) {
      console.warn(`[DAI-Miner] Result methodsHash rotated mid-job (${result.methodsHash.slice(0, 12)}… vs ${String(currentHash).slice(0, 12)}…) — deferring to deep validation`);
    }
    return true;
  }

  startBlockProduction() {
    // Every miner mines continuously. Mining is aborted when a new valid
    // block arrives from the network, then immediately restarted on the
    // new tip — same as Bitcoin's mining loop.
    this._miningController = null;
    this._miningActive = false;
    this._mineLoop();
  }

  async _mineLoop() {
    if (this._miningActive) return;
    this._miningActive = true;
    try {
      while (true) {
        // Wait for any in-progress sync to complete before mining on a new tip
        while (this._syncInProgress) {
          await new Promise(r => setTimeout(r, 200));
        }
        this._miningController = new AbortController();
        const result = await this.proposeBlock(this._miningController.signal);
        if (!result) {
          // Aborted by incoming block — tiny pause, then restart on new tip
          await new Promise(r => setTimeout(r, 50));
        }
        // Block found or aborted — either way restart
      }
    } finally {
      this._miningActive = false;
    }
  }

  // Call this when a valid block arrives from the network to abort mining
  _abortMining() {
    if (this._miningController && !this._miningController.signal.aborted) {
      this._miningController.abort();
    }
  }

  async proposeBlock(abortSignal) {
    if (this._syncInProgress) return null;
    const previous = this.chain[this.chain.length - 1];

    // Pace the chain to one block per 5 seconds (MIN_BLOCK_SPACING_MS). Pack
    // whatever is ready when the window ends. Do not wait for the section caps.
    const earliest = (previous.timestamp || 0) + MIN_BLOCK_SPACING_MS;
    while (Date.now() < earliest) {
      if (abortSignal?.aborted || this._syncInProgress) return null;
      await new Promise(r => setTimeout(r, Math.min(1000, earliest - Date.now())));
    }

    // === Fixed 1 DAI per block + Strict Work Quality Filter ===
    // Only results that passed validateResultWork are allowed in blocks.
    // Non-destructive take: results stay in the (persisted) queue until a block
    // that includes them is actually applied (_applyBlockState removes them by
    // mined requestId). So an aborted block or a restart never drops a pending
    // reward — the worker still gets paid from a later block.
    // Round-robin by worker, then stop at the token, DAI-fee, or byte cap.
    const candidates = this.pendingValidResults
      .filter(r => r?.requestId && !this.minedRequestIds.has(r.requestId));
    const repView = this._reputation || replayReputation(this.chain || []);
    const ordered = orderJobResultsRoundRobin(candidates);
    const eligible = limitJobResultsByReputation(ordered, repView, previous.height);
    const dedupedResults = packJobResults(eligible, this.pendingBrainTransitions || []);

    // `tokens` on each result is the metered weight. The validator reads the same field.
    const validWorkSubmissions = dedupedResults.map(r => ({
      nodeId: r.minerWallet,
      requestId: r.requestId,
      proofHash: r.getResultHash ? r.getResultHash() : `result-${r.requestId}`,
      tokens: workTokens(r),
    }));

    // No AI work: share the keepalive with active peers (proposer excluded).
    const activePeersForReward = validWorkSubmissions.length === 0
      ? (this.peers || []).filter(p => p.wallet && p.wallet !== (this.config.daiWallet || this.config.wallet))
      : [];

    const coinbase = calculateBlockRewards(validWorkSubmissions, previous.height + 1, activePeersForReward);

    // Parent-height chain score. The file in quality.json is not an input.
    if (coinbase.proposerReward > 0) {
      const score = repView.scoreAt(this.config.wallet, previous.height);
      coinbase.proposerReward = scaleProposerReward(coinbase.proposerReward, score);
    }

    // Pull any pending txs from bootnodes that we missed via gossip (e.g. after a restart)
    await this._syncMempoolFromBootnodes();

    // Fee order, then the transfer count and byte caps. No fixed cap of 50 or 100.
    const pendingTxs = packTransfers(this.txMempool.getPending());

    const stateRoot      = this.walletManager.getStateRoot();
    const brainStateRoot = computeBrainStateRoot(getBrainDataDir());
    // Snapshot transitions now but only consume them if PoW succeeds.
    // Unsigned ratings are dropped. reputationAfter is stamped here.
    const feedbackPack = packJobFeedback(
      this.pendingBrainTransitions,
      repView,
      previous.height + 1,
      dedupedResults,
    );
    const brainTransitions = [...feedbackPack.packed];
    if (brainStateRoot) brainTransitions.push({ type: 'brain-state-root', hash: brainStateRoot });
    this._pendingFeedbackPack = feedbackPack;

    const newBlock = new DAIBlock({
      height: previous.height + 1,
      previousHash: previous.blockHash || await previous.getHash(),
      timestamp: Date.now(),
      minerWallet: this.config.wallet,
      jobResults: dedupedResults,
      stateTransitions: brainTransitions,
      transactions: pendingTxs,
      coinbaseReward: coinbase,
      difficulty: this.currentDifficulty,
      chainWork: computeChainWork(previous.chainWork, this.currentDifficulty),
      stateRoot,
      brainStateRoot,
    });

    const attempts = await mineBlockThreaded(newBlock, this.currentDifficulty, abortSignal);

    if (attempts === null) return null; // aborted by incoming block

    if (newBlock.meetsDifficultySync()) {
      // PoW succeeded — now safe to consume the transitions we snapshotted above.
      // Packed ratings are copies, so match those by jobId. Dropped ratings leave
      // the queue. A rating whose worker is not on chain yet stays pending.
      const pack = this._pendingFeedbackPack || { packed: brainTransitions, drop: [] };
      const packedFeedback = new Set(
        pack.packed.filter(t => t?.type === 'job-feedback').map(t => t.jobId),
      );
      const droppedFeedback = new Set(
        (pack.drop || []).filter(t => t?.type === 'job-feedback').map(t => t.jobId),
      );
      const snapSet = new Set(pack.packed.filter(t => t && t.type !== 'job-feedback' && t.type !== 'brain-state-root'));
      this.pendingBrainTransitions = this.pendingBrainTransitions.filter(t => {
        if (t?.type === 'job-feedback' && (packedFeedback.has(t.jobId) || droppedFeedback.has(t.jobId))) return false;
        return !snapSet.has(t);
      });
      this._pendingFeedbackPack = null;
      this._persistPendingTransitions();   // the queue shrank — record that before a restart can replay them

      // Sign the block with our identity key after PoW is solved
      if (this.identityWallet) newBlock.sign(this.identityWallet);

      // Store the computed hash so peers can verify linkage without re-computing.
      // Re-computation breaks when getHashSync() changes after old blocks are mined.
      newBlock.blockHash = newBlock.getHashSync();

      // Mark these requestIds as mined so no peer or restart re-mines them
      for (const r of dedupedResults) {
        if (r.requestId) this.minedRequestIds.add(r.requestId);
      }

      this.chain.push(newBlock);
      this._applyBlockReputation(newBlock);
      this.txIndex.addBlock(newBlock);
      this._advanceTxLedger(newBlock);
      this.chainStore.saveBlock(newBlock);
      console.log(`[DAI-Miner] Produced block #${newBlock.height} (nonce ${newBlock.nonce})`);

      // Apply transactions from self-mined block — _applyBlockState is only called
      // for received blocks; we must do it here so balances/nonces update and the
      // mempool clears when this node is the block producer.
      const appliedTxHashes = [];
      for (const txData of (newBlock.transactions || [])) {
        const tx = DAITransaction.fromJSON(txData);
        const pinnedSpend = Wallet.authorizeSignature(
          tx.signingPublicKey, tx.txHash, tx.signature,
          tx.mldsaPublicKey, tx.mldsaSignature,
          this.txLedger?.mldsaKeys?.get(tx.from) || null,
        );
        if (pinnedSpend) continue;
        if (this.walletManager.applyTransaction(tx) === true) {
          const txCur = tx.currency || 'DAI';
          appliedTxHashes.push(tx.txHash);
          this.balanceJournal.record(newBlock.height, tx.from, -(tx.amount + tx.fee), 1, tx.txHash, txCur);
          this.balanceJournal.record(newBlock.height, tx.to, tx.amount, 0, tx.txHash, txCur);
          if (tx.fee > 0) {
            this.walletManager.credit(newBlock.minerWallet, tx.fee, txCur);
            this.balanceJournal.record(newBlock.height, newBlock.minerWallet, tx.fee, 0, tx.txHash, txCur);
          }
          this.submissionHistory.push({
            id: tx.txHash, type: 'send', from: tx.from, to: tx.to,
            amount: tx.amount, fee: tx.fee || 0, currency: txCur, timestamp: tx.timestamp,
            blockHeight: newBlock.height, status: 'mined',
          });
        }
      }
      if (appliedTxHashes.length) this.txMempool.onBlockApplied(appliedTxHashes);

      // Credit the proposer reward via claim store so gossip echo doesn't double-credit.
      if (this.config.wallet && coinbase.proposerReward > 0) {
        const proposerKey = `proposer-${newBlock.height}`;
        if (this.rewardClaimStore.claimIfNotAlready(proposerKey)) {
          this.walletManager.credit(this.config.wallet, coinbase.proposerReward);
          this.balanceJournal.record(newBlock.height, this.config.wallet, coinbase.proposerReward, 0, proposerKey);
          console.log(`[DAI-Miner] Credited ${(coinbase.proposerReward / DAI_DECIMALS).toFixed(4)} DAI (proposer) to ${this.config.wallet}`);
        }
      }

      // Credit any worker rewards this node earned (works for both produced and received blocks)
      this.processIncomingBlockRewards(newBlock);

      // Broadcast the new block to the network
      this.gossip.publish('new-block', newBlock.toJSON());

      // Submit to bootnodes — send a batch if the bootnode fell behind (crash/restart recovery)
      this._pushBlocksToBootnodes(newBlock).catch(() => {});

      // Process stateTransitions for this self-mined block and mark the height so
      // _applyBlockState skips them when the block echoes back via gossip.
      if (newBlock.stateTransitions?.length) {
        this._appliedStateTransitionHeights.add(newBlock.height);
        for (const tx of newBlock.stateTransitions) {
          await this.processStateTransition(tx);
        }
      }
    }
  }

  // For testing / external control
  injectScanRequest(request) {
    if (this.onScanRequest) this.onScanRequest(request);
  }

  // Push a newly produced block to all bootnodes.
  // If a bootnode is behind (returned lower height or rejected), send it the missing batch.
  async _pushBlocksToBootnodes(newBlock) {
    const bootnodes = this.config.bootnodes || [];
    if (!bootnodes.length) return;

    const newBlockJson = newBlock.toJSON ? newBlock.toJSON() : newBlock;

    await Promise.allSettled(bootnodes.map(async (bootnode) => {
      const base = bootnode.endsWith('/') ? bootnode : bootnode + '/';
      try {
        // First, check what height the bootnode is at
        const tipRes = await fetch(`${base}chain/tip`, { signal: AbortSignal.timeout(5000) });
        if (!tipRes.ok) return;
        const tip = await tipRes.json();
        const bootnodeHeight = tip.height ?? 0;
        const localHeight = newBlock.height;

        if (bootnodeHeight >= localHeight) {
          // Bootnode is ahead of us — our new block is orphaned. Trigger a catch-up sync.
          if (!this._syncInProgress) {
            console.log(`[DAI-Miner] Bootnode ${bootnode} is ahead (${bootnodeHeight} vs ${localHeight}) — triggering sync`);
            this._syncInProgress = true;
            this._abortMining();
            this.syncFromBootnodes().catch(() => {}).finally(() => { this._syncInProgress = false; });
          }
          return;
        }

        let payload;
        if (bootnodeHeight < localHeight - 1 && localHeight - bootnodeHeight <= 200) {
          // Bootnode is behind — send the full missing range as a batch
          const missing = this.chain
            .filter(b => b.height > bootnodeHeight && b.height <= localHeight)
            .map(b => b.toJSON ? b.toJSON() : b);
          payload = JSON.stringify(missing);
          console.log(`[DAI-Miner] Bootnode ${bootnode} is behind (${bootnodeHeight} vs ${localHeight}), sending ${missing.length} missing blocks`);
        } else {
          payload = JSON.stringify(newBlockJson);
        }

        await fetch(`${base}submit-block`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: payload,
          signal: AbortSignal.timeout(10000),
        });
      } catch { /* unreachable bootnode — silently skip */ }
    }));
  }

  /**
   * Public status for monitoring / other miners / dashboards
   */
  getStatus() {
    return {
      wallet: this.config.daiWallet || this.config.wallet,
      daiWallet: this.config.daiWallet || this.config.wallet,
      model: this.config.model || 'qwen2.5:1.5b',
      chainHeight: this.chain.length - 1,
      totalJobsProcessed: this.totalJobsProcessed || 0,
      peers: (this.peers || []).length,
      computeEnabled: this.config.computeEnabled,
      quality: this.qualityStats,
      reputation: this._reputationScore(this.config.wallet) / 100,
      rewardMultiplier: (this._reputationScore(this.config.wallet) / 100).toFixed(2),
      tflops: this.tflops || null,
      mcpIds: this.mcp?.listServerIds?.() || [],
      ctx_size: this.hardwareRow?.ctx_size || null,
      parallel: this.hardwareRow?.parallel || null,
    };
  }

  /**
   * Apply penalty for submitting low-quality / malicious work.
   * Graduated slashing + strike system for repeat offenders.
   */
  applySlashing(penalty = 0.1) {
    const recentInvalid = this.submissionHistory
      .filter(s => !s.isValid && Date.now() - s.timestamp < 1000 * 60 * 60 * 24)
      .length;

    let effectivePenalty = penalty;
    let newStrikes = false;

    // Strike system
    if (recentInvalid >= 3) {
      this.qualityStats.strikes = (this.qualityStats.strikes || 0) + 1;
      newStrikes = true;

      if (this.qualityStats.strikes >= 3) {
        this.isTemporarilyRestricted = true;
        console.warn(`[DAI-Miner] ⚠️  TEMPORARILY RESTRICTED due to repeated low-quality submissions.`);
      }

      effectivePenalty = Math.max(effectivePenalty, 0.20 + (this.qualityStats.strikes * 0.05));
    }

    const previous = this.reputation;
    this.reputation = Math.max(0.05, this.reputation - effectivePenalty);

    if (newStrikes) {
      console.warn(`[DAI-Miner] Strike #${this.qualityStats.strikes} recorded. Reputation: ${previous.toFixed(2)} → ${this.reputation.toFixed(2)}`);
    } else {
      console.warn(`[DAI-Miner] Reputation slashed by ${effectivePenalty}. ${previous.toFixed(2)} → ${this.reputation.toFixed(2)}`);
    }

    this._saveQualityState();
  }

  /**
   * Simple challenge mechanism (software protection).
   * Other miners (or the node itself) can flag a suspicious result.
   * If many flags accumulate against a miner, it triggers slashing.
   */
  flagSuspiciousResult(targetMinerWallet, reason = 'suspicious low-quality result') {
    if (!this.flaggedResults) this.flaggedResults = {};

    if (!this.flaggedResults[targetMinerWallet]) {
      this.flaggedResults[targetMinerWallet] = [];
    }

    this.flaggedResults[targetMinerWallet].push({
      timestamp: Date.now(),
      reason,
      flaggedBy: this.config.wallet,
    });

    const flags = this.flaggedResults[targetMinerWallet].length;

    if (flags >= 3) {
      console.warn(`[DAI-Miner] Multiple flags received for ${targetMinerWallet}. Applying defensive slash.`);
      // Self-protective measure: if we're the one being flagged a lot, we can react (in real network this would be gossip-based)
      if (targetMinerWallet === this.config.wallet) {
        this.applySlashing(0.10);
      }
    }
  }

  _getQualityStatePath() {
    const dir = path.join(os.homedir(), '.dai-miner');
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return path.join(dir, 'quality.json');
  }

  _loadQualityState() {
    try {
      const file = this._getQualityStatePath();
      if (fs.existsSync(file)) {
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (data.qualityStats) this.qualityStats = data.qualityStats;
        // data.reputation and data.chainScore are a cache of the replay.
        // Deleting the file does not change the score. Replay does.
        if (Array.isArray(data.submissionHistory)) this.submissionHistory = data.submissionHistory;
      }
    } catch (e) {
      console.warn('[DAI-Miner] Could not load quality state:', e.message);
    }
  }

  _saveQualityState() {
    try {
      const file = this._getQualityStatePath();
      const data = {
        qualityStats: this.qualityStats,
        chainScore: this._reputationScore(this.config.wallet),
        submissionHistory: this.submissionHistory.slice(-200), // keep last 200 entries
        lastUpdated: Date.now(),
      };
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
    } catch (e) {
      console.warn('[DAI-Miner] Could not save quality state:', e.message);
    }
  }

  _recordSubmission(isValid, requestId, validationData = {}) {
    this.submissionHistory.push({
      timestamp: Date.now(),
      requestId,
      isValid,
      signalsEvaluated: validationData.signalsEvaluated || 0,
      liveCount: validationData.liveCount || 0,
      realDAIUsed: validationData.realDAIUsed ?? false,
    });

    // Trim history to last 500 entries in memory
    if (this.submissionHistory.length > 500) {
      this.submissionHistory = this.submissionHistory.slice(-500);
    }
  }

  /**
   * Handle on-chain published signals / methods updates.
   * Called when a block contains relevant stateTransitions.
   */
  async processStateTransition(transition) {
    if (!transition) return;
    // Channel money moves only in the ledger (_advanceTxLedger). Doing it here
    // as well would debit twice when this node both mines and applies the block.
    if (isChannelTransition(transition)) return;

    // Brain mutations — replayed on all nodes so brain state stays deterministic
    if (transition.type === 'brain-feedback' || transition.type === 'brain-weight') {
      if (!this.brainSync) this._initBrainSync();
      if (this.brainSync) {
        const brain = await getBrain().catch(() => null);
        if (brain) {
          const eventType = transition.type === 'brain-feedback' ? 'feedback' : 'weight_update';
          const eventData = transition.type === 'brain-feedback'
            ? { address: transition.address, aiVerdict: transition.aiVerdict, correction: transition.correction, comment: transition.comment, signals: transition.signals }
            : { method: transition.method, voteType: transition.voteType, vote: transition.vote, stakeWeight: transition.stakeWeight, feedback: transition.feedback };
          const syntheticEvent = { type: eventType, data: eventData, ts: Date.now(), eventHash: crypto.createHash('sha256').update(JSON.stringify({ eventType, eventData })).digest('hex').slice(0, 24) };
          await this.brainSync.applyEvent(syntheticEvent, brain);
        }
      }
      return;
    }

    if (transition.type === 'brain-state-root') return; // informational only

    // Job submission history — reconstruct job record on new nodes
    if (transition.type === 'job-submitted') {
      if (this.jobResults && !this.jobResults.has(transition.jobId)) {
        this.jobResults.set(transition.jobId, {
          id: transition.jobId,
          status: 'archived',
          job: { id: transition.jobId, type: transition.jobType, payload: { address: transition.address }, skillId: transition.skillId, requesterAddress: transition.requesterAddress, maxBudget: transition.maxBudget },
          result: null,
          createdAt: transition.timestamp,
          updatedAt: transition.timestamp,
        });
      }
      return;
    }

    // P2P order/trade lifecycle — rebuild order book from chain on new nodes
    if (transition.type === 'p2p-order-created') {
      if (this._appliedP2PIds.has(`order-${transition.id}`)) return;
      this.p2pOrderStore.ingestGossipOrder(transition);
      if (transition.side === 'sell' && transition.escrowLocked) {
        await this._reconcileWalletToLedger(transition.maker, transition.baseAsset || 'DAI');
        this.p2pEscrow.lock(this.walletManager, transition.maker, transition.daiAmount, transition.baseAsset || 'DAI');
      }
      return;
    }
    if (transition.type === 'p2p-order-cancelled') {
      if (this._appliedP2PIds.has(`order-cancel-${transition.orderId}`)) return;
      const cancelOrder = this.p2pOrderStore.getOrder(transition.orderId);
      if (cancelOrder && cancelOrder.status !== 'cancelled') {
        this.p2pOrderStore.cancelOrder(transition.orderId);
        if (transition.side === 'sell' && transition.escrowLocked) {
          this.p2pEscrow.release(this.walletManager, transition.maker, transition.daiAmount, transition.baseAsset || 'DAI');
        }
      }
      return;
    }
    if (transition.type === 'p2p-trade-created') {
      if (this._appliedP2PIds.has(`trade-${transition.id}`)) return;
      this.p2pOrderStore.ingestGossipTrade(transition);
      if (transition.orderSide === 'buy') {
        await this._reconcileWalletToLedger(transition.taker, transition.baseAsset || 'DAI');
        this.p2pEscrow.lock(this.walletManager, transition.taker, transition.daiAmount, transition.baseAsset || 'DAI');
      }
      return;
    }
    if (transition.type === 'p2p-trade-payment-sent') {
      if (this._appliedP2PIds.has(`trade-${transition.tradeId}-payment-sent`)) return;
      this.p2pOrderStore.markPaymentSent(transition.tradeId);
      return;
    }
    if (transition.type === 'p2p-trade-release') {
      if (this._appliedP2PIds.has(`trade-${transition.tradeId}-release`)) return;
      const releaseTrade = this.p2pOrderStore.getTrade(transition.tradeId);
      if (releaseTrade) {
        const relBase = transition.baseAsset || 'DAI';
        this.p2pEscrow.release(this.walletManager, transition.recipient, transition.daiAmount, relBase);
        if (transition.referralFee > 0 && transition.referrer) {
          this.p2pEscrow.release(this.walletManager, transition.referrer, transition.referralFee, relBase);
          this.p2pReferral.recordFee(transition.referrer, transition.referralFee, transition.tradeId);
        }
        this.p2pOrderStore.completeTrade(transition.tradeId);
      }
      return;
    }
    if (transition.type === 'p2p-trade-cancel') {
      if (this._appliedP2PIds.has(`trade-${transition.tradeId}-cancel`)) return;
      const cancelTrade = this.p2pOrderStore.getTrade(transition.tradeId);
      if (cancelTrade) {
        if (transition.escrowLocked) {
          this.p2pEscrow.release(this.walletManager, transition.locker, transition.daiAmount, transition.baseAsset || 'DAI');
        }
        this.p2pOrderStore.cancelTrade(transition.tradeId);
      }
      return;
    }
    // Atomic on-chain swap: both legs move in one transition. Mirrors the
    // canonical-ledger branch in tx-ledger.applyP2PEscrowTransition; the escrow
    // already holds the base (locked at order create on every node).
    if (transition.type === 'p2p-swap-filled') {
      if (this._appliedP2PIds.has(`swap-${transition.tradeId}`)) return;
      this._appliedP2PIds.add(`swap-${transition.tradeId}`);
      const base  = transition.baseAsset  || 'DAI';
      const quote = transition.quoteAsset || 'DAI';
      const refFee = transition.referralFee || 0;
      // Quote leg: taker -> maker
      this.walletManager.debit(transition.taker, transition.quoteAmount, quote);
      this.walletManager.credit(transition.quoteRecipient || transition.maker, transition.quoteAmount, quote);
      // Base leg: escrow -> taker (minus referral fee)
      this.p2pEscrow.release(this.walletManager, transition.baseRecipient || transition.taker, transition.baseAmount - refFee, base);
      if (refFee > 0 && transition.referrer) {
        this.p2pEscrow.release(this.walletManager, transition.referrer, refFee, base);
        this.p2pReferral.recordFee(transition.referrer, refFee, transition.tradeId);
      }
      this.p2pOrderStore.completeTrade(transition.tradeId);
      return;
    }
    if (transition.type === 'p2p-trade-dispute') {
      if (this._appliedP2PIds.has(`trade-${transition.tradeId}-dispute`)) return;
      this.p2pOrderStore.disputeTrade(transition.tradeId, { reason: transition.reason });
      return;
    }

    // Skill audit verdict — replayed on proposer node to finalize the proposal
    if (transition.type === 'skill-audit-result') {
      this._applySkillAuditResult(transition, null);
      return;
    }

    // Job payment lifecycle transitions. The score moves in _applyBlockReputation,
    // which replays the block. A rating does not subtract from a file.
    if (transition.type === 'job-feedback') return;
    if (transition.type === 'job-escrow') {
      if (!transition.paymentTxHash && !this._appliedEscrowJobIds.has(transition.jobId)) return;
      void this._applyEscrow(transition).catch(err =>
        console.warn('[DAI-Miner] job-escrow apply failed:', err?.message || err));
      return;
    }
    if (transition.type === 'job-settled' || transition.type === 'job-timeout') {
      this._applySettlement(transition);
      return;
    }

    // Published skills are stored. Graduation and stake transitions are not applied,
    // and they must not mint a balance.
    if (transition.type === 'skill-graduated' || transition.type === 'skill-staked' || transition.type === 'skill-unstaked') {
      return;
    }
    if (transition.type === 'skill-proposed' || transition.type === 'skill-deprecated') {
      const replayTransition = transition.type === 'skill-proposed'
        ? { ...transition, networkSourced: true }
        : transition;
      skillsManager.processTransition(replayTransition);
      return;
    }

    if (!this.methodsManager) return;

    if (transition.type === 'methods-update' || transition.type === 'signals-update') {
      console.log(`[DAI-Miner] Received on-chain signals update (hash=${transition.hash})`);

      if (transition.methods && Array.isArray(transition.methods)) {
        const updated = await this.methodsManager.applyPublishedUpdate(transition.methods, {
          source: 'on-chain',
          hash: transition.hash,
        });

        if (updated) {
          console.log('[DAI-Miner] ✓ Applied on-chain methods update. New hash:', this.methodsManager.hash);
        }
      } else if (transition.cid) {
        // Future: fetch full list from IPFS using the CID in the transition
        this.methodsManager.lastKnownCID = transition.cid;
        console.log('[DAI-Miner] Saw on-chain CID for signals list:', transition.cid);
        await this.methodsManager.sync(); // will try IPFS path if configured
      }
    }
  }

  // ── Skill staking helpers ───────────────────────────────────────────────────

  _getStakeDir() {
    return getBrainDataDir() || path.join(os.homedir(), '.dai-miner', 'brain');
  }

  _initStakeVault() {
    try {
      const stakeDir = this._getStakeDir();
      fs.mkdirSync(stakeDir, { recursive: true });
      const vaultRefPath = path.join(stakeDir, 'skill_stake_vault.json');
      if (fs.existsSync(vaultRefPath)) {
        const { address } = JSON.parse(fs.readFileSync(vaultRefPath, 'utf8'));
        // Verify the vault wallet exists in walletManager (has signing keys)
        if (this.walletManager.loadWallet(address)) {
          this.SKILL_STAKE_VAULT = address;
        } else {
          // Vault reference exists but wallet file missing — recreate
          const vault = this.walletManager.createWallet();
          fs.writeFileSync(vaultRefPath, JSON.stringify({ address: vault.address }));
          this.SKILL_STAKE_VAULT = vault.address;
          console.log(`[DAI-Miner] Skill stake vault recreated: ${vault.address}`);
        }
      } else {
        const vault = this.walletManager.createWallet();
        fs.writeFileSync(vaultRefPath, JSON.stringify({ address: vault.address }));
        this.SKILL_STAKE_VAULT = vault.address;
        console.log(`[DAI-Miner] Skill stake vault created: ${vault.address}`);
      }
    } catch (e) {
      console.warn('[DAI-Miner] Skill stake vault init failed:', e.message);
    }
  }

  _loadSkillStakes() {
    try {
      const stakesPath = path.join(this._getStakeDir(), 'skill_stakes.json');
      if (!fs.existsSync(stakesPath)) return;
      const data = JSON.parse(fs.readFileSync(stakesPath, 'utf8'));
      this._skillStakes = new Map();
      for (const [skillId, entry] of Object.entries(data)) {
        this._skillStakes.set(skillId, {
          total: entry.total || 0,
          stakers: new Map(Object.entries(entry.stakers || {})),
        });
      }
      console.log(`[DAI-Miner] Loaded skill stakes: ${this._skillStakes.size} skills`);
    } catch (e) {
      console.warn('[DAI-Miner] Failed to load skill stakes:', e.message);
    }
  }

  _saveSkillStakes() {
    try {
      const stakesPath = path.join(this._getStakeDir(), 'skill_stakes.json');
      const data = {};
      for (const [skillId, entry] of this._skillStakes) {
        data[skillId] = {
          total: entry.total || 0,
          stakers: Object.fromEntries(entry.stakers || new Map()),
        };
      }
      fs.writeFileSync(stakesPath, JSON.stringify(data, null, 2));
    } catch (e) {
      console.warn('[DAI-Miner] Failed to save skill stakes:', e.message);
    }
  }

  // Returns true if the skill is active on this node.
  // DEFAULT_ENABLED_SKILLS are on unless the user explicitly toggled them off.
  // All other skills are off unless the user explicitly enabled them.
  isSkillEnabled(skillId) {
    if (skillId === 'poh_identity') skillId = 'dai_identity';
    if (DEFAULT_ENABLED_SKILLS.has(skillId)) {
      return !this._explicitDisabled.has(skillId);
    }
    return this._skillPrefs.has(skillId);
  }

  _loadSkillPrefs() {
    try {
      const prefsPath = path.join(this._getStakeDir(), 'skill_prefs.json');
      if (!fs.existsSync(prefsPath)) {
        // First run: start with all defaults enabled
        for (const id of DEFAULT_ENABLED_SKILLS) this._skillPrefs.add(id);
        this._saveSkillPrefs();
        console.log(`[DAI-Miner] Initialized skill prefs with ${DEFAULT_ENABLED_SKILLS.size} default skills`);
        return;
      }
      const data = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
      const enabled  = Array.isArray(data.enabled)  ? data.enabled  : [];
      const disabled = Array.isArray(data.disabled)  ? data.disabled  : [];
      this._skillPrefs       = new Set(enabled);
      this._explicitDisabled = new Set(disabled);
      // Auto-enable any new default skills not yet seen in this node's prefs
      const seenDefaults = new Set(data.seenDefaults || []);
      let changed = false;
      for (const id of DEFAULT_ENABLED_SKILLS) {
        if (!seenDefaults.has(id) && !this._explicitDisabled.has(id)) {
          this._skillPrefs.add(id);
          changed = true;
        }
      }
      if (changed) this._saveSkillPrefs();
      console.log(`[DAI-Miner] Loaded skill prefs: ${this._skillPrefs.size} enabled, ${this._explicitDisabled.size} explicitly disabled`);
    } catch (e) {
      console.warn('[DAI-Miner] Failed to load skill prefs:', e.message);
    }
  }

  _saveSkillPrefs() {
    try {
      const prefsPath = path.join(this._getStakeDir(), 'skill_prefs.json');
      fs.writeFileSync(prefsPath, JSON.stringify({
        enabled:       [...this._skillPrefs],
        disabled:      [...this._explicitDisabled],
        seenDefaults:  [...DEFAULT_ENABLED_SKILLS],
      }, null, 2));
    } catch (e) {
      console.warn('[DAI-Miner] Failed to save skill prefs:', e.message);
    }
  }
}

// Allow direct execution for testing
if (import.meta.url === `file://${process.argv[1]}`) {
  const node = new DAIMinerNode({
    wallet: process.env.DAI_WALLET || 'test-miner-wallet',
  });
  node.start().catch((e) => {
    console.error(e?.message || e);
    process.exit(e?.code === 'MINER_LOCK_CONFLICT' ? 1 : 1);
  });
}
