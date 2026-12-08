/**
 * Task cascade planner + executor.
 *
 * Turns a free-text user request into ordered stages of parallel tasks
 * (skills, MCP tools, HF datasets, HF model suggestions), runs them, and
 * synthesizes a final answer (mixture-of-agents style — inspired by Sakana
 * Fugu: multiple specialist proposers, then one aggregator).
 *
 * Two planners share this executor:
 *   - planTaskCascade (this file) — heuristic: regex segments + catalog
 *     trigger hits + shop fan-out. Sync, no LLM. Fallback when the catalog
 *     planner is off, parse-fails, or finds no candidates.
 *   - planCatalogCascade (mcp-planner.js) — catalog-first LLM JSON plan
 *     over a short candidate list, with extracted arguments and dependsOn.
 *
 * Stages run sequentially (so "weather yesterday AND generate an image with
 * the degree on it" can feed stage-1 weather into stage-2 image intent).
 * Tasks inside a stage run in parallel (e.g. 10 ecommerce MCP shops).
 * `_mcpChat` stays the fast path for simple single-tool chat (letter-pick);
 * this cascade is what actually fills MCP schemas for multi-intent requests.
 */

import { presentChatReply } from './chat-reply.js';
import { needsDatasetLookup, searchDatasets, disambiguateDataset } from '../datasets/hf-dataset-search.js';
import { needsHfModelLookup, searchModelsWithFallback, pickRelevantModels, formatModelSuggestions } from '../datasets/hf-model-search.js';
import * as hfDatasetManager from '../datasets/hf-dataset-manager.js';
import { searchCards, explicitSkillRequest, pinnedCards } from './mcp-catalog.js';
import { argsMayBeEmpty, missingRequiredArgs, shapeArgValue } from './mcp-arg-value.js';

const MAX_MCP_FANOUT = 8;

function localDatasetIdIn(text, ids) {
  const lower = String(text || '').toLowerCase();
  const ordered = [...(ids || [])].map(id => String(id)).sort((a, b) => b.length - a.length);
  return ordered.find(id => id && lower.includes(id.toLowerCase())) || null;
}

function programIdIn(text, ids) {
  const lower = String(text || '').toLowerCase();
  const ordered = [...(ids || [])]
    .map(id => String(id))
    .filter(id => /^[a-z0-9][a-z0-9-]{0,63}$/.test(id))
    .sort((a, b) => b.length - a.length);
  return ordered.find(id => new RegExp(`(?:^|[^a-z0-9-])${id}(?:[^a-z0-9-]|$)`).test(lower)) || null;
}

const SPLIT_RE = /\s*\b(?:and also|as well as|as well|and then|then|and|also|plus|additionally|, then)\b\s*[,;]?\s*/i;

/** True when the sentence asks for more than one job ("… and then …"). */
export function hasMultipleIntents(message) {
  return SPLIT_RE.test(String(message || ''));
}
const CONVERSATIONAL_RE = /^(hi|hello|hey|thanks|thank you|ok|okay|yes|no|sure|great|cool|got it|makes sense|sounds good|nice|perfect|good|bye|see you|lol|haha|awesome|interesting|are you|what is your|what's your|how are you)\b/i;
const CREATION_RE = /\b(?:create|write|generate|build|implement|draft|code up|code me)\b/i;
const BUY_RE = /\b(?:where (?:do|can) i (?:buy|get|find)|buy|purchase|price of|cheapest|compare prices?|best (?:deal|price)|shop for|order)\b/i;
const PRODUCT_RE = /\b(?:product|sku|stock|inventory|catalog|listing|shop|store|ecommerce|e-commerce)\b/i;

function segmentNeedsWebSearch(segment) {
  const s = (segment || '').toLowerCase();
  if (/\b(search|google|look up|find out|web search|look into|browse|research)\b/.test(s)) return true;
  if (/\b(today|right now|currently|this (week|month|year)|just now|breaking|live|real.?time)\b/.test(s)) return true;
  if (/\b(latest|recent|newest|just (released|announced|happened)|this morning|yesterday|last (week|night|month))\b/.test(s)) return true;
  if (/\b(news|headline|update|score|result|match|game|event|happening)\b/.test(s)) return true;
  if (/\b(price|cost|rate|exchange rate|weather|forecast|temperature|status|outage)\b/.test(s)) return true;
  if (/\b(2024|2025|2026)\b/.test(s)) return true;
  if (/https?:\/\/|www\./.test(s)) return true;
  return false;
}

function scoreSkill(skill, segLower) {
  let score = 0;
  for (const t of (skill.triggers || [])) {
    if (segLower.includes(String(t).toLowerCase())) score += String(t).trim().split(/\s+/).length;
  }
  return score;
}

function skillOnlyPlan(skill, message) {
  const task = {
    kind: 'skill',
    id: `skill:${skill.id}`,
    skillId: skill.id,
    input: { message, query: message },
    skillContext: skill.context || null,
    segment: message,
  };
  return {
    type: 'tasks',
    stages: [[task]],
    reason: `skill:${skill.id}`,
    legacy: { type: 'skill', skillId: skill.id, input: task.input, skillContext: task.skillContext },
  };
}

function mcpOnlyPlan(card, args, message) {
  const qualified = card.qualified || `${card.mcpId}__${card.tool}`;
  return {
    type: 'tasks',
    stages: [[{
      kind: 'mcp',
      id: `mcp:${qualified}`,
      server: card.mcpId,
      tool: qualified,
      bareTool: card.tool,
      cardId: card.id,
      arguments: args,
      argKeys: card.argKeys || [],
      inputSchema: card.inputSchema,
      segment: message,
    }]],
    reason: `mcp:${qualified}`,
  };
}

/**
 * A request that already names its tool does not go through the model planner.
 * "Use the code_audit skill" is that skill. A message that starts with a tool
 * trigger ("aws docs. …", "bitcoin. …") is that tool, with its real arguments.
 * Returns null when the message is ordinary free text.
 */
export function directPlan(message, ctx = {}) {
  const full = String(message || '').trim();
  if (!full) return null;
  const namedId = explicitSkillRequest(full);
  if (namedId) {
    const skill = (ctx.skills || []).find(s => s.id === namedId);
    if (skill) return skillOnlyPlan(skill, full);
  }
  // "weather yesterday and generate an image" is two jobs. Don't pin the first phrase.
  if (SPLIT_RE.test(full)) return null;
  const pinned = pinnedCards(ctx.catalogCards || [], full);
  if (pinned.length !== 1) return null;
  const args = buildMcpArgs(pinned[0], full);
  // The message named one tool, and that tool cannot be called from this text.
  // Falling through would pick a different tool and fail it with the same sentence.
  if (!args) return { type: 'chat', reason: `unfilled:${pinned[0].qualified || pinned[0].tool}` };
  return mcpOnlyPlan(pinned[0], args, full);
}

/**
 * Plan a cascade from a user message.
 *
 * @param {string} message
 * @param {object} ctx
 * @param {Array}  ctx.skills - skillsManager.getAllSkills() filtered active
 * @param {Array}  ctx.mcpTools - [{name, server, tool, description}]
 * @param {string} [ctx.brainDataDir]
 * @returns {{ type: 'chat'|'tasks', stages?: Array<Array<object>>, reason?: string }}
 */
export function planTaskCascade(message, ctx = {}) {
  const skills = ctx.skills || [];
  const mcpTools = ctx.mcpTools || [];
  const catalogCards = ctx.catalogCards || [];
  const localDatasetIds = Array.isArray(ctx.localDatasetIds) ? ctx.localDatasetIds : [];
  const full = String(message || '').trim();
  if (!full) return { type: 'chat' };

  const namedProgram = programIdIn(full, ctx.programIds || []);
  const direct = namedProgram ? null : directPlan(full, ctx);
  if (direct) return direct;

  const segments = full.split(SPLIT_RE).map(s => s.trim()).filter(Boolean);
  const segs = segments.length ? segments : [full];

  const webSearchSkill = skills.find(s => s.id === 'web_search');
  const usedSkillIds = new Set();
  const stages = []; // each stage = array of tasks run in parallel
  let creationSegment = null;

  // ── Per-segment specialist tasks ──────────────────────────────────────────
  for (const segment of segs) {
    const segLower = segment.toLowerCase();
    const stage = [];

    // Skills by trigger score
    const hits = skills
      .map(s => ({ skill: s, score: scoreSkill(s, segLower) }))
      .filter(h => h.score > 0)
      .sort((a, b) => b.score - a.score);

    const cardHits = searchCards(catalogCards, segment, 3);
    if (cardHits.length) {
      for (const c of cardHits.slice(0, 2)) {
        const cardArgs = buildMcpArgs(c, segment);
        if (!cardArgs) continue;   // nothing fillable — calling it would only be rejected
        stage.push({
          kind: 'mcp',
          id: `mcp:${c.mcpId}__${c.tool}`,
          server: c.mcpId,
          tool: c.qualified || `${c.mcpId}__${c.tool}`,
          bareTool: c.tool,
          arguments: cardArgs,
          argKeys: c.argKeys || [],
          inputSchema: c.inputSchema,
          segment,
        });
      }
    }

    if (hits.length) {
      const best = hits.find(h => !usedSkillIds.has(h.skill.id))?.skill;
      // Prefer a matching catalog/MCP card over generic web_search.
      if (best && !(best.id === 'web_search' && cardHits.length)) {
        usedSkillIds.add(best.id);
        stage.push({
          kind: 'skill',
          id: `skill:${best.id}`,
          skillId: best.id,
          input: { message: segment, query: segment },
          skillContext: best.context || null,
          segment,
        });
      }
    } else if (webSearchSkill && !usedSkillIds.has('web_search')
               && !CONVERSATIONAL_RE.test(segment)
               && !cardHits.length
               && segmentNeedsWebSearch(segment)) {
      usedSkillIds.add('web_search');
      stage.push({
        kind: 'skill',
        id: 'skill:web_search',
        skillId: 'web_search',
        input: { message: segment, query: segment },
        skillContext: webSearchSkill.context || null,
        segment,
      });
    } else if (!creationSegment && CREATION_RE.test(segment) && !needsHfModelLookup(segment)) {
      creationSegment = segment;
    }

    // Dataset intent. A file-picker id named in the message is that dataset.
    // A Hugging Face mention still plans a dataset task with no local id.
    const named = localDatasetIdIn(segment, localDatasetIds)
      || (segs.length === 1 ? localDatasetIdIn(full, localDatasetIds) : null);
    if (named || needsDatasetLookup(segment) || (segs.length === 1 && needsDatasetLookup(full))) {
      stage.push({
        kind: 'dataset',
        id: named ? `dataset:${named}` : `dataset:${segment.slice(0, 40)}`,
        query: segment,
        ...(named ? { datasetId: named } : {}),
        segment,
      });
    }

    // Media generation (image/video/audio)
    if (needsHfModelLookup(segment)) {
      stage.push({
        kind: 'hf-model',
        id: `hf-model:${segment.slice(0, 40)}`,
        query: segment,
        segment,
        // Hint: if a prior stage will produce weather/data, include it in the prompt later
        dependsOnPrior: stage.length === 0 && stages.length > 0,
      });
    }

    if (stage.length) stages.push(stage);
  }

  // ── Multi-MCP business intelligence (whole-message) ───────────────────────
  // "where do I buy X" with N shop MCPs → fan-out relevant servers (capped),
  // never the entire builtin catalog.
  if (mcpTools.length && (BUY_RE.test(full) || PRODUCT_RE.test(full))) {
    const shopCards = searchCards(
      catalogCards.filter(c => /shop|store|product|price|buy|commerce/i.test(`${c.summary} ${(c.tags || []).join(' ')} ${c.tool}`)),
      full,
      MAX_MCP_FANOUT,
    );
    const byServer = new Map();
    const sourceTools = shopCards.length
      ? mcpTools.filter(t => shopCards.some(c => c.mcpId === t.server))
      : mcpTools;
    for (const t of sourceTools) {
      if (!byServer.has(t.server)) byServer.set(t.server, []);
      byServer.get(t.server).push(t);
    }
    const mcpStage = [];
    for (const [server, tools] of byServer) {
      if (mcpStage.length >= MAX_MCP_FANOUT) break;
      // Prefer a tool whose name/description smells like search/list/product/price
      const preferred = tools.find(t =>
        /search|find|list|product|item|price|catalog|query|lookup|get_/i.test(`${t.tool} ${t.description || ''}`)
      ) || tools[0];
      const toolArgs = buildMcpArgs(preferred, full);
      if (!toolArgs) continue;   // nothing fillable — calling it would only be rejected
      mcpStage.push({
        kind: 'mcp',
        id: `mcp:${server}__${preferred.tool}`,
        server,
        tool: preferred.name, // already namespaced server__tool
        bareTool: preferred.tool,
        arguments: toolArgs,
        segment: full,
      });
    }
    if (mcpStage.length) {
      // MCP BI runs first so later synthesis can compare across shops
      stages.unshift(mcpStage);
    }
  } else if (mcpTools.length && stages.length === 0 && !CONVERSATIONAL_RE.test(full)) {
    // Single-turn: if nothing else matched but MCP tools exist and the question
    // looks actionable, offer one best-effort tool call stage (model can still
    // answer without them if they fail).
    // Skip — leave to _mcpChat tool loop for free-form tool use.
  }

  if (namedProgram) {
    stages.unshift([{
      kind: 'program-launch',
      id: `program:${namedProgram}`,
      programId: namedProgram,
      segment: full,
    }]);
  }

  // Sequence: "create X and audit it" (knowledge-only skill after creation)
  if (stages.length === 1 && stages[0].length === 1 && stages[0][0].kind === 'skill' && creationSegment) {
    const skillId = stages[0][0].skillId;
    const skill = skills.find(s => s.id === skillId);
    if (skill && !skill.hasCode) {
      return {
        type: 'tasks',
        stages: [
          [{ kind: 'llm-generate', id: 'gen:create', query: creationSegment, segment: creationSegment }],
          [{ ...stages[0][0], afterGeneration: true }],
        ],
        reason: `sequence: generate then ${skillId}`,
      };
    }
  }

  if (!stages.length) {
    // Whole-message fallbacks (no segment skill match)
    if (needsHfModelLookup(full)) {
      return { type: 'tasks', stages: [[{ kind: 'hf-model', id: 'hf-model:full', query: full, segment: full }]], reason: 'hf-model' };
    }
    const namedFull = localDatasetIdIn(full, localDatasetIds);
    if (namedFull) {
      return { type: 'tasks', stages: [[{ kind: 'dataset', id: `dataset:${namedFull}`, query: full, datasetId: namedFull, segment: full }]], reason: 'dataset' };
    }
    if (needsDatasetLookup(full)) {
      return { type: 'tasks', stages: [[{ kind: 'dataset', id: 'dataset:full', query: full, segment: full }]], reason: 'dataset' };
    }
    return { type: 'chat' };
  }

  // If we have media-gen in a later stage and web_search/data in an earlier one,
  // mark media tasks as context-dependent (executor injects prior outputs).
  for (let i = 1; i < stages.length; i++) {
    for (const t of stages[i]) {
      if (t.kind === 'hf-model' || t.kind === 'llm-generate') t.dependsOnPrior = true;
    }
  }

  const nTasks = stages.reduce((n, s) => n + s.length, 0);
  if (nTasks === 1 && stages[0][0].kind === 'skill') {
    // Preserve simple single-skill shape for back-compat callers
    const t = stages[0][0];
    return {
      type: 'tasks',
      stages,
      reason: `skill:${t.skillId}`,
      // compatibility fields used by existing /chat/route consumers
      legacy: { type: 'skill', skillId: t.skillId, input: t.input, skillContext: t.skillContext },
    };
  }

  return {
    type: 'tasks',
    stages,
    reason: `cascade: ${stages.map(s => s.map(t => t.kind + (t.skillId ? ':' + t.skillId : t.server ? ':' + t.server : '')).join('+')).join(' → ')}`,
  };
}

/**
 * Execute a planned cascade.
 *
 * @param {object} plan - from planTaskCascade
 * @param {object} runners
 * @param {Function} runners.runSkill(skillId, input) → output
 * @param {Function} runners.callMcp(toolName, args) → string
 * @param {Function} runners.llm(messages, opts) → string
 * @param {Function} [runners.getBrainDataDir] → string|null
 * @param {string} [runners.model]
 * @param {string} userMessage
 * @returns {Promise<{ reply: string, results: Array, stages: number }>}
 */
export async function executeTaskCascade(plan, runners, userMessage) {
  if (!plan || plan.type !== 'tasks' || !plan.stages?.length) {
    return { reply: null, results: [], stages: 0 };
  }

  const allResults = [];
  let priorContext = '';
  const priorById = {};
  const priorSnippets = {};

  for (let si = 0; si < plan.stages.length; si++) {
    const stage = plan.stages[si];
    const stageResults = (await Promise.all(stage.map(async (task) => {
      const started = Date.now();
      let resolved = task;
      if (task.kind === 'mcp') {
        const args = resolveTaskArgs(task, priorById, userMessage);
        // No declared argument could be filled. Calling the tool would only
        // produce "missing required field", which is not an answer.
        if (args == null) return null;
        resolved = { ...task, arguments: args };
      }
      try {
        const raw = await runOneTask(resolved, runners, userMessage, priorContext, priorSnippets);
        const step = unwrapStep(raw);
        const row = { ...resolved, ok: true, output: step.output, ms: Date.now() - started };
        if (step.tokensUsed != null && Number.isFinite(Number(step.tokensUsed))) {
          row.tokensUsed = Math.max(0, Math.floor(Number(step.tokensUsed)));
        }
        return row;
      } catch (e) {
        return { ...resolved, ok: false, error: e.message || String(e), ms: Date.now() - started };
      }
    }))).filter(Boolean);
    allResults.push(...stageResults);

    for (const r of stageResults) {
      priorById[r.id] = r;
      if (r.cardId) priorById[r.cardId] = r;
      priorSnippets[r.id] = { id: r.id, kind: r.kind, ok: r.ok, output: r.ok ? r.output : r.error };
      priorById[r.id].extracted = r.ok ? extractUsefulFields(r.output) : {};
    }

    // Structured JSON per task id, plus the flat string the aggregator already uses.
    const bits = stageResults.map(r => {
      if (!r.ok) return `[${r.id}] ERROR: ${r.error}`;
      const body = typeof r.output === 'string' ? r.output : JSON.stringify(r.output, null, 2);
      return `[${r.id}]\n${String(body).slice(0, 4000)}`;
    });
    const structured = JSON.stringify(
      Object.fromEntries(Object.entries(priorSnippets).map(([k, v]) => [k, {
        ok: v.ok, kind: v.kind,
        output: typeof v.output === 'string' ? v.output.slice(0, 2000) : v.output,
      }])),
    );
    priorContext = (priorContext ? priorContext + '\n\n' : '') + bits.join('\n\n')
      + `\n\n[structured]\n${structured.slice(0, 6000)}`;
  }

  if (!allResults.length) return { reply: null, results: [], stages: plan.stages.length, reason: plan.reason };
  const reply = await aggregateResults(userMessage, allResults, priorContext, runners, plan);
  return { reply, results: allResults, stages: plan.stages.length, reason: plan.reason };
}

export function isPlaceholder(v) {
  if (v == null || v === '') return true;
  if (typeof v !== 'string') return false;
  return /^\$/.test(v) || /^\{\{/.test(v) || v === 'null' || v === 'TBD' || v === '<pending>';
}

/** Pull lat/lon/city/name out of a tool result so a later stage can fill args. */
export function extractUsefulFields(output) {
  let obj = output;
  if (typeof output === 'string') {
    try { obj = JSON.parse(output); } catch { return {}; }
  }
  if (!obj || typeof obj !== 'object') return {};
  const out = {};
  const grab = (key, aliases) => {
    for (const a of aliases) {
      if (obj[a] != null && obj[a] !== '') { out[key] = obj[a]; return; }
    }
  };
  grab('latitude', ['latitude', 'lat']);
  grab('longitude', ['longitude', 'lon', 'lng']);
  grab('city', ['city', 'place', 'name', 'display_name']);
  grab('query', ['query', 'q']);
  const hit = Array.isArray(obj.hits) ? obj.hits[0] : null;
  if (hit && typeof hit === 'object') {
    if (out.latitude == null && hit.lat != null) out.latitude = hit.lat;
    if (out.longitude == null && hit.lon != null) out.longitude = hit.lon;
    if (out.city == null && (hit.name || hit.display_name)) out.city = hit.name || hit.display_name;
  }
  return out;
}

function collectedPriorFields(task, priorById) {
  const extracted = {};
  for (const dep of task.dependsOn || []) {
    const prior = priorById[dep];
    if (!prior?.ok) continue;
    Object.assign(extracted, prior.extracted || extractUsefulFields(prior.output));
  }
  // If no explicit dependsOn, still let later stages see the last prior outputs.
  if (!Object.keys(extracted).length) {
    for (const prior of Object.values(priorById)) {
      if (prior?.ok && prior.extracted) Object.assign(extracted, prior.extracted);
    }
  }
  return extracted;
}

function declaredArgKeys(task) {
  if (Array.isArray(task?.argKeys) && task.argKeys.length) {
    return task.argKeys.filter(k => typeof k === 'string' && k);
  }
  const props = task?.inputSchema?.properties;
  if (props && typeof props === 'object') {
    return Object.keys(props).filter(k => Object.prototype.hasOwnProperty.call(props, k));
  }
  return [];
}

/**
 * Prefer arguments the planner already filled, but only under names the tool
 * declared. A model that always sends `query` used to miss `search_phrase`,
 * `question`, or `repoName`, and the tool rejected the call. Values the model
 * did put on a real key are kept. Anything else is filled from the user text,
 * then from earlier steps (lat/lon, city). Returns null when the tool listed
 * its arguments and none of them could be filled — the caller skips it.
 */
export function resolveTaskArgs(task, priorById, userMessage) {
  const text = task.segment || userMessage;
  const allowed = declaredArgKeys(task);
  let args = (task.arguments && typeof task.arguments === 'object') ? { ...task.arguments } : {};
  const stray = [];
  if (allowed.length) {
    const kept = {};
    for (const [k, v] of Object.entries(args)) {
      if (isPlaceholder(v)) continue;
      if (!allowed.includes(k)) {
        if (typeof v === 'string') stray.push(v);
        continue;
      }
      if (typeof v === 'string') {
        const shaped = shapeArgValue(k, v);
        if (shaped == null || shaped === '') continue;
        kept[k] = shaped;
      } else {
        kept[k] = v;
      }
    }
    if (Object.keys(kept).length) {
      args = { ...kept };
    } else {
      args = { ...(buildMcpArgs({ argKeys: allowed, inputSchema: task.inputSchema }, text) || {}) };
    }
    if (stray.length) {
      const strayVal = stray.slice().sort((a, b) => a.length - b.length)[0];
      for (const k of allowed) {
        if (kept[k] != null) continue;
        if (!MCP_TEXT_KEYS.includes(k)) continue;
        const shaped = shapeArgValue(k, strayVal);
        if (shaped == null || shaped === '') continue;
        if (args[k] == null || args[k] === text) args[k] = shaped;
      }
    }
    for (const k of Object.keys(args)) if (!allowed.includes(k)) delete args[k];
  } else {
    const concrete = Object.entries(args).filter(([, v]) => !isPlaceholder(v));
    if (!concrete.length) {
      const filled = buildMcpArgs({ inputSchema: task.inputSchema }, text);
      if (filled) args = { ...filled };
    }
  }
  const extracted = collectedPriorFields(task, priorById);
  for (const [k, v] of Object.entries(args)) {
    if (isPlaceholder(v) && extracted[k] != null) args[k] = extracted[k];
  }
  if (args.latitude == null && extracted.latitude != null && (!allowed.length || allowed.includes('latitude'))) args.latitude = extracted.latitude;
  if (args.longitude == null && extracted.longitude != null && (!allowed.length || allowed.includes('longitude'))) args.longitude = extracted.longitude;
  if (isPlaceholder(args.city) && extracted.city && (!allowed.length || allowed.includes('city'))) args.city = extracted.city;
  if (isPlaceholder(args.query) && extracted.query && (!allowed.length || allowed.includes('query'))) args.query = extracted.query;
  const concrete = Object.entries(args).filter(([, v]) => !isPlaceholder(v));
  if (allowed.length && !concrete.length && !argsMayBeEmpty(allowed)) return null;
  if (allowed.length && missingRequiredArgs(allowed, args, task.inputSchema)) return null;
  return args;
}

/**
 * Build arguments for a blind MCP call from the user's text.
 *
 * Previously every tool got { query, message, q } set to the whole message,
 * regardless of what it declared. Two failure modes followed. A tool that
 * declares none of those keys received nothing useful and rejected the call —
 * onion-search__fetch_pages takes only `indexes`, so it answered "indexes
 * required" and the work was wasted twice, once on a peer and again on the
 * local fallback. And spraying three synonyms meant a tool reading any of them
 * got the same value under a key it never asked for.
 *
 * Now only declared properties are filled. Search fields keep the sentence with
 * the instruction tail removed. A word, hostname, owner/repo, city, or currency
 * is extracted, and a tool whose required value is not in the sentence is
 * skipped instead of being called and rejected.
 */
const MCP_TEXT_KEYS = ['query', 'q', 'search', 'search_query', 'search_phrase', 'keyword', 'keywords',
  'text', 'message', 'prompt', 'input', 'question', 'term', 'product', 'need',
  'libraryName', 'library', 'repoName', 'word', 'title', 'slug', 'category',
  'owner', 'repo', 'path', 'name', 'resource_type'];

function schemaProps(tool) {
  const props = tool?.inputSchema?.properties;
  if (!props || typeof props !== 'object') return null;
  const keys = Object.keys(props).filter((k) => Object.prototype.hasOwnProperty.call(props, k));
  return keys.length ? props : null;
}

function assignShaped(args, key, text, prop) {
  if (prop?.type === 'number' || prop?.type === 'integer' || prop?.type === 'boolean') return;
  if (prop?.type === 'array' || key === 'keywords') {
    const words = shapeArgValue('keywords', text);
    if (Array.isArray(words) && words.length) args[key] = words;
    return;
  }
  const value = shapeArgValue(key, text);
  if (value == null || value === '') return;
  args[key] = value;
}

function finishBlindArgs(argKeys, args, schema) {
  if (missingRequiredArgs(argKeys, args, schema)) return null;
  if (Object.keys(args).length) return args;
  if (argsMayBeEmpty(argKeys)) return {};
  return null;
}

export function buildMcpArgs(tool, text) {
  const props = schemaProps(tool);
  const hasArgKeys = Array.isArray(tool?.argKeys);
  const argKeys = hasArgKeys
    ? tool.argKeys.filter((k) => typeof k === 'string' && k && !Object.prototype.hasOwnProperty.call(Object.prototype, k))
    : [];

  // Catalog cards publish argKeys and no JSON schema. Fill every key the card
  // listed, with a value that key can accept. An empty argKeys list is a tool
  // that takes no text (Hacker News, NASA, a trust receipt) and is called as {}.
  if (!props && hasArgKeys) {
    const args = {};
    for (const key of argKeys) assignShaped(args, key, text, null);
    return finishBlindArgs(argKeys, args, null);
  }

  // No schema published: fall back to the old generic shape rather than refusing
  // to call a tool that never declared its inputs. The instruction tail is still
  // stripped so the tool does not search for "Answer briefly…".
  if (!props) {
    const q = shapeArgValue('query', text) || text;
    return { query: q, message: q, q };
  }
  if (argKeys.length) {
    const args = {};
    for (const key of argKeys) assignShaped(args, key, text, props[key]);
    const required = Array.isArray(tool.inputSchema?.required) ? tool.inputSchema.required : [];
    for (const key of required) {
      if (args[key] != null && args[key] !== '') continue;
      assignShaped(args, key, text, props[key]);
    }
    return finishBlindArgs(argKeys, args, tool.inputSchema);
  }
  for (const key of MCP_TEXT_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) continue;
    const args = {};
    assignShaped(args, key, text, props[key]);
    if (Object.keys(args).length) return args;
  }
  return null;   // nothing text-shaped to fill — not callable blind
}

// For each candidate model, ask `findPeersWithModel` (runners.findPeersWithModel
// — see miner-node.js) whether a live peer already self-reports having it
// installed (/status.installedHfModels), so the hf-model task result can say
// so instead of only ever suggesting the user install it themselves. Returns
// {} immediately, with no calls, when there's nothing to check or no such
// runner was provided (e.g. the fanned-out 'cascade-task' job path).
export async function findHfModelPeerCounts(models, findPeersWithModel) {
  const peerCounts = {};
  if (!models?.length || typeof findPeersWithModel !== 'function') return peerCounts;
  const settled = await Promise.allSettled(models.map(m => findPeersWithModel(m.id)));
  models.forEach((m, i) => {
    const peers = settled[i].status === 'fulfilled' ? settled[i].value : [];
    if (peers?.length) peerCounts[m.id] = peers.length;
  });
  return peerCounts;
}

// Exported so a job claiming a single fanned-out cascade task (see
// planToFanOutJobs / miner-node.js's 'cascade-task' job type) can run exactly
// that one task the same way executeTaskCascade's own per-stage loop does.
export async function runOneTask(task, runners, userMessage, priorContext, priorSnippets = {}) {
  switch (task.kind) {
    case 'skill': {
      const input = { ...(task.input || {}), message: task.segment || userMessage, query: task.input?.query || task.segment || userMessage };
      return runners.runSkill(task.skillId, input);
    }
    case 'mcp': {
      const args = { ...(task.arguments || {}) };
      return runners.callMcp(task.tool, args);
    }
    case 'dataset': {
      const brainDataDir = runners.getBrainDataDir?.() || null;
      const model = runners.model;
      // A file-picker id stays a file-picker id. Do not replace it with a
      // Hugging Face catalog match when this node does not have the file.
      if (task.datasetId && typeof runners.queryLocalDataset === 'function') {
        const local = await runners.queryLocalDataset(task.datasetId, {
          query: task.query || userMessage,
          filters: task.filters,
          columns: task.columns,
          limit: task.limit,
        });
        if (local && local.notLocal !== true) {
          if (local.enabled === false) {
            return { datasetId: task.datasetId, installed: true, enabled: false, slice: null, note: 'dataset disabled' };
          }
          return {
            datasetId: task.datasetId,
            installed: true,
            enabled: true,
            sensitivity: local.sensitivity,
            slice: local.slice || JSON.stringify(local.rows || []).slice(0, 6000),
            rows: local.rows,
          };
        }
        return {
          datasetId: task.datasetId,
          installed: false,
          slice: null,
          note: `Dataset "${task.datasetId}" is not on this node`,
        };
      }
      const candidates = await searchDatasets(task.query || userMessage, 8);
      const datasetId = await disambiguateDataset(task.query || userMessage, candidates, { model });
      if (!datasetId) return { datasetId: null, note: 'No matching dataset found' };
      if (brainDataDir && hfDatasetManager.isInstalled(brainDataDir, datasetId)) {
        const slice = hfDatasetManager.loadRelevantSlice(brainDataDir, datasetId, task.query || userMessage);
        return { datasetId, installed: true, slice };
      }
      return {
        datasetId,
        installed: false,
        candidates: candidates.slice(0, 5),
        note: `Dataset "${datasetId}" is not installed. User may download via POST /api/hf-dataset/${datasetId}/download`,
      };
    }
    case 'hf-model': {
      const q = task.dependsOnPrior && priorContext
        ? `${task.query || userMessage}\n\nContext from previous steps:\n${priorContext.slice(0, 2000)}`
        : (task.query || userMessage);
      const candidates = await searchModelsWithFallback(q);
      const models = await pickRelevantModels(q, candidates, { model: runners.model });
      const peerCounts = await findHfModelPeerCounts(models, runners.findPeersWithModel);
      return { models, peerCounts, suggestion: formatModelSuggestions(q, models, { peerCounts }) };
    }
    case 'exec': {
      if (typeof runners.runExec !== 'function') throw new Error('exec runner is not available');
      return runners.runExec(task.exec || task);
    }
    case 'program-launch': {
      if (typeof runners.launchProgram !== 'function') throw new Error('program runner is not available');
      return runners.launchProgram({
        programId: task.programId,
        channel: task.channel,
        channelId: task.channelId,
        mode: task.mode || ((task.channel || task.channelId) ? 'play' : 'open'),
      });
    }
    case 'llm-generate': {
      let prompt = task.query || userMessage;
      if (task.dependsOnPrior && priorContext) {
        prompt = `${prompt}\n\nContext from previous steps:\n${priorContext.slice(0, 3000)}`;
      }
      return runners.llm([{ role: 'user', content: prompt }], { model: runners.model, timeoutMs: 60_000 });
    }
    default:
      throw new Error(`Unknown task kind: ${task.kind}`);
  }
}

/** In-process meter the cascade runner attaches to a step result. Not a skill output. */
export const DAI_STEP = Symbol.for('dai.receipt.step');

export function daiStep(output, meta = {}) {
  return {
    [DAI_STEP]: {
      tokensUsed: meta.tokensUsed,
      computeMs: meta.computeMs,
    },
    output,
  };
}

function unwrapStep(value) {
  if (!value || typeof value !== 'object' || !value[DAI_STEP]) return { output: value };
  return {
    output: value.output,
    tokensUsed: value[DAI_STEP].tokensUsed,
    computeMs: value[DAI_STEP].computeMs,
  };
}

/** Max characters of one specialist result the aggregator will read. */
export const AGGREGATOR_BLOCK_MAX_CHARS = 5000;

/**
 * The aggregator's system + user prompt. Exported so the fee estimator sizes the
 * exact text the model will get instead of a hand-copied guess that would drift.
 * `blocks` is the already-joined "### id (kind)\nbody" section.
 */
export function buildAggregatorPrompt(userMessage, blocks, plan = {}) {
  const system = [
    'You are the aggregator in a multi-agent task cascade (mixture-of-agents style).',
    'Specialist tools/skills/MCPs already ran. Synthesize ONE clear final answer for the user.',
    'Rules:',
    '- Write clear Markdown. Be specific — names, numbers, prices, links, temperatures.',
    '- The answer is prose. Do not return the specialist payload as JSON, CSV, YAML, or XML unless the user asked for that format.',
    '- When multiple shops/MCPs returned data, compare them (price, availability, description).',
    '- When a step searched the web and another asked for an image, include the facts AND a ready-to-use image prompt that embeds the key numbers (e.g. temperature).',
    '- If a specialist failed, work with what you have and note the gap briefly.',
    '- Do not invent tool results that were not provided.',
    '- Cite forecast facts and tool outputs; never fabricate weather or place data.',
    plan.hasHfModel ? '- An "hf-model" result is a list of Hugging Face models that MIGHT fit — it is a search result, not generated media. No image, video or audio was produced. Never say something was "generated", "created" or "made"; say which models were found and that the user (or a paid compute job) would still need to run one.' : '',
    plan.synthesisNotes ? `- Synthesis guidance: ${String(plan.synthesisNotes).slice(0, 400)}` : '',
  ].filter(Boolean).join('\n');

  const user = `User request:\n${userMessage}\n\nSpecialist results:\n${blocks}\n\nProduce the final answer now.`;
  return { system, user };
}

async function aggregateResults(userMessage, results, priorContext, runners, plan = {}) {
  // Fast path: single successful text-like result
  if (results.length === 1 && results[0].ok) {
    const r = results[0];
    if (r.kind === 'hf-model' && r.output?.suggestion) return presentChatReply(userMessage, r.output.suggestion);
    if (r.kind === 'llm-generate' && typeof r.output === 'string') return presentChatReply(userMessage, r.output);
    if (r.kind === 'mcp' && typeof r.output === 'string') {
      // Still synthesize for polish
    }
  }

  const blocks = results.map(r => {
    if (!r.ok) return `### ${r.id} (failed)\n${r.error}`;
    let body;
    if (r.kind === 'hf-model') {
      body = `[SEARCH RESULT, NOT GENERATED — these models were found, none has run]\n${r.output?.suggestion || JSON.stringify(r.output?.models || [], null, 2)}`;
    } else if (r.kind === 'dataset') {
      if (r.output?.slice) body = `Dataset ${r.output.datasetId} rows:\n${r.output.slice}`;
      else body = JSON.stringify(r.output, null, 2);
    } else if (typeof r.output === 'string') body = r.output;
    else body = JSON.stringify(r.output, null, 2);
    return `### ${r.id} (${r.kind}${r.skillId ? ':' + r.skillId : ''}${r.server ? ' @' + r.server : ''})\n${String(body).slice(0, AGGREGATOR_BLOCK_MAX_CHARS)}`;
  }).join('\n\n');

  const hasHfModel = results.some(r => r.kind === 'hf-model');
  const { system, user } = buildAggregatorPrompt(userMessage, blocks, { ...plan, hasHfModel });

  try {
    const reply = await runners.llm(
      [{ role: 'system', content: system }, { role: 'user', content: user }],
      { model: runners.model, timeoutMs: 60_000 },
    );
    if (reply && String(reply).trim()) return presentChatReply(userMessage, String(reply).trim());
  } catch { /* fall through */ }

  // Fallback without LLM. Still prose unless the user asked for a data format.
  return presentChatReply(userMessage, results.map(r => {
    if (!r.ok) return `**${r.id}** failed: ${r.error}`;
    if (r.kind === 'hf-model') return r.output?.suggestion || '';
    if (typeof r.output === 'string') return r.output;
    return `**${r.id}**\n\`\`\`json\n${JSON.stringify(r.output, null, 2).slice(0, 3000)}\n\`\`\``;
  }).filter(Boolean).join('\n\n---\n\n') || 'No results from the task cascade.');
}

/** Convert a cascade plan into a list of fan-out job descriptors (for multi-miner). */
export function planToFanOutJobs(plan, base = {}) {
  if (!plan?.stages?.length) return [];
  const jobs = [];
  for (const stage of plan.stages) {
    for (const t of stage) {
      if (t.kind === 'skill') {
        jobs.push({ type: 'skill', skillId: t.skillId, payload: t.input, _cascadeId: base.cascadeId, _taskId: t.id });
      } else if (t.kind === 'dataset' || t.kind === 'hf-model' || t.kind === 'mcp' || t.kind === 'llm-generate') {
        jobs.push({
          type: 'compute',
          payload: {
            prompt: t.segment || t.query || base.message,
            cascadeTask: t,
            route: false,
          },
          _cascadeId: base.cascadeId,
          _taskId: t.id,
        });
      }
    }
  }
  return jobs;
}
