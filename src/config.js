/**
 * DAI Miner Network - Config Loader
 *
 * Supports multiple config locations with clear precedence.
 * This makes the developer experience much better after `git clone`.
 *
 * Resolution order (first match wins):
 *   1. DAI_CONFIG env var (full path)
 *   2. ./ .dai-miner/config.json   (local dot directory)
 *   3. ./config.json               (project root - very convenient after clone)
 *   4. <script-dir>/.dai-miner/config.json
 *   5. ~/.dai-miner/config.json    (global user config)
 *
 * When no config exists, we intelligently decide where to create the default:
 * - Inside the source tree → prefer local .dai-miner/config.json
 * - Normal installed usage → global ~/.dai-miner/config.json
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const GLOBAL_CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

/**
 * Detect whether we appear to be running inside the dai-miner-network source tree.
 */
function isRunningInSourceTree(cwd, scriptDir) {
  return (
    fs.existsSync(path.join(scriptDir, 'src', 'miner-node.js')) ||
    fs.existsSync(path.join(cwd, 'src', 'miner-node.js')) ||
    fs.existsSync(path.join(scriptDir, 'package.json'))
  );
}

/**
 * Resolve which config file to use.
 * Returns { path, source, willCreate? }
 */
export function resolveConfigPath({ allowCreate = true } = {}) {
  // 1. Explicit full path override (highest priority)
  if (process.env.DAI_CONFIG) {
    return {
      path: process.env.DAI_CONFIG,
      source: 'env-override',
    };
  }

  const cwd = process.cwd();
  const scriptDir = __dirname;

  const candidates = [
    // Root config.json is the most convenient after "git clone + cp config.example.json config.json"
    {
      path: path.join(cwd, 'config.json'),
      source: 'local-root',
    },
    {
      path: path.join(cwd, '.dai-miner', 'config.json'),
      source: 'local-dotdir',
    },
    {
      path: path.join(scriptDir, '.dai-miner', 'config.json'),
      source: 'script-local',
    },
    {
      path: GLOBAL_CONFIG_PATH,
      source: 'global',
    },
  ];

  // Return the first existing file
  for (const candidate of candidates) {
    if (fs.existsSync(candidate.path)) {
      return {
        path: candidate.path,
        source: candidate.source,
      };
    }
  }

  // No config exists yet — decide smart default creation location
  if (!allowCreate) {
    return {
      path: GLOBAL_CONFIG_PATH,
      source: 'global',
    };
  }

  const inSourceTree = isRunningInSourceTree(cwd, scriptDir);

  if (inSourceTree) {
    // Developer / "just cloned" experience: create local config
    const localPath = path.join(cwd, '.dai-miner', 'config.json');
    return {
      path: localPath,
      source: 'local-dotdir',
      willCreate: true,
    };
  }

  // Normal user / installed binary flow
  return {
    path: GLOBAL_CONFIG_PATH,
    source: 'global',
    willCreate: true,
  };
}

/**
 * Load config. Creates a default if none exists.
 * Returns { config, path, source }
 */
export function loadConfig() {
  const resolved = resolveConfigPath({ allowCreate: true });

  let config;

  if (fs.existsSync(resolved.path)) {
    config = JSON.parse(fs.readFileSync(resolved.path, 'utf8'));
  } else {
    // Create default config at the resolved location
    const dir = path.dirname(resolved.path);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    config = getDefaultConfig();
    fs.writeFileSync(resolved.path, JSON.stringify(config, null, 2));

    const locationDesc = resolved.source === 'local-dotdir' || resolved.source === 'local-root'
      ? 'local project config'
      : 'global user config';

    console.log(`✅ Created default config at: ${resolved.path} (${locationDesc})`);
  }

  return {
    config,
    path: resolved.path,
    source: resolved.source,
  };
}

/**
 * The default config written for first-time users.
 * Note: bootnodes is intentionally left empty here. Users (especially after clone)
 * are expected to add their own via config.example.json or manually.
 */
export function getDefaultConfig() {
  return {
    wallet: 'YOUR_SOLANA_ADDRESS_HERE',
    // Inference runs in-process on QVAC. `model` is a QVAC model id/alias
    // (qwen3-1.7b, qwen3-8b, …) or a GGUF URL — no Ollama, no ollamaUrl.
    model: 'qwen3-1.7b',
    inferenceMode: 'auto', // "auto" | "gpu" | "cpu"
    autoStart: true,

    // === Bootnodes (critical for real network participation) ===
    // Add one or more stable bootnodes here so you can sync the chain.
    // Example:
    // "bootnodes": [
    //   "http://your-bootnode-ip:8080"
    // ],
    bootnodes: [],

    // === New recommended RPC format (provider + key) ===
    // This is much cleaner than manually pasting full URLs.
    rpc: {
      solana: { provider: "helius", apiKey: "" },
      "1": { provider: "alchemy", apiKey: "" },
      "8453": { provider: "alchemy", apiKey: "" },
      "42161": { provider: "alchemy", apiKey: "" }
    },

    // Use overrides for chains where your main provider is weak (BTC, TRON, TON, XLM, etc.)
    rpcOverrides: {
      btc: "https://mempool.space/api",
      tron: "",
      ton: "",
      xlm: "https://horizon.stellar.org"
    },

    // Etherscan (and Etherscan-family) API key — required for many Ethereum signals
    // (Etherscan, Basescan, Arbiscan, Polygonscan, BscScan, etc. usually accept the same key)
    etherscanApiKey: "",

    // === External AI providers (cloud fallback when local QVAC + peers are unavailable) ===
    // Keyed by provider id: "anthropic" | "openai" | "xai" | "gemini" | "deepseek" | "alisa" | "custom"
    // Alisa stores folderId (Yandex Cloud folder) next to apiKey. The chat call is
    // Alice AI LLM at ai.api.cloud.yandex.net, with Api-Key auth.
    aiProviders: {},

    // === External MCP servers (standard MCP format) ===
    // { "serverId": { "command": "npx", "args": ["-y", "pkg"], "env": {}, "url": "https://…", "headers": { "X-Api-Key": "…" } } }
    // HTTP connectors accept arbitrary `headers` — not only Authorization: Bearer.
    mcpServers: {},

    // Builtin tool packs (public-apis, onion-search). On by default; not written into mcpServers.
    mcpBuiltin: {
      enabled: true,
      disabled: [],
    },

    // Address-book catalog + peer dispersal for MCP/skill tools.
    mcpCatalog: {
      enabled: true,
      maxHotConnections: 16,
      retrieveK: 12,
      disperse: true,
      plannerEnabled: true,
      maxTasks: 6,
      maxStages: 3,
      maxParallelPerStage: 4,
      plannerTimeoutMs: 20000,
    },

    // Currency the UI converts balances into for display. Never affects what is
    // held or paid — purely how a balance is shown. Empty means "no conversion".
    // Resolved by src/rates/display-rates.js: traded rates first, forex second,
    // and nothing at all when no DAI/USD market exists to anchor against.
    displayCurrency: 'USD',

    // Shipped no-auth HTTP MCPs — none require a key, login or OAuth, and each
    // connects lazily on first use. Partner set: tandem, inside-ads, goji,
    // akari-trust, akari, ai-portal, airshelf. Public knowledge/docs set: deepwiki,
    // context7, gitmcp, microsoft-learn, aws-knowledge, cloudflare-docs, solana,
    // huggingface.
    // Not written into mcpServers — mute with enabled:false or disabled: ["goji"].
    mcpDefaultHttp: {
      enabled: true,
      disabled: [],
    },

    // Blockchain chat history search — Meilisearch auto-starts with the node (mandatory).
    // Clients use GET /api/search/* on walletApiPort; Meilisearch stays on localhost:7700.
    meilisearch: {
      mandatory: true,
      autoStart: true,
      port: 7700,
      bindHost: "127.0.0.1",
      host: "http://127.0.0.1:7700",
      apiKey: "",
      indexJobs: "dai-chat-history",
      dataDir: "",
      startupTimeoutMs: 90000,
    },

    // Local IPFS (Kubo) — auto-starts with the node to back up chain + brain
    // state and let peers bootstrap from snapshots. Zero-config: the binary is
    // downloaded on first run to ~/.dai-miner/bin and the repo lives in
    // ~/.dai-miner/ipfs. Gateway is 8081 to avoid the bootnode's 8080.
    // Set autoStart:false (or env DAI_SKIP_IPFS=1) to disable.
    ipfs: {
      autoStart: true,
      apiPort: 5001,
      gatewayPort: 8081,
      bindHost: "127.0.0.1",
      startupTimeoutMs: 60000,
    },

    // Opt-in multi-device model pooling (QVAC SDK clustered inference over
    // RPC). Off by default: the RPC channel is unauthenticated, so this is
    // for a person's OWN devices on a shared private topic, not the open
    // miner network. workerOnly:true on a device that should only lend
    // memory and never initiate its own clustered load. Device count and
    // which accelerators join are QVAC's; this config does not cap them.
    qvacCluster: {
      autoStart: false,
      topic: "",
      allowRemote: false,
      workerOnly: false,
      minPeers: 1,
      discoverTimeoutMs: 4000,
    },

    // Populated by the GUI onboarding flow
    daiWallet: "",
    onboarded: false,
  };
}

/**
 * Save (overwrite) a config object to a specific path.
 */
export function saveConfig(config, targetPath) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(targetPath, JSON.stringify(config, null, 2));
}

/**
 * Small helper used by CLI "dai-miner config" and status commands.
 */
export function getConfigLocationInfo() {
  const resolved = resolveConfigPath({ allowCreate: false });
  const exists = fs.existsSync(resolved.path);

  return {
    path: resolved.path,
    source: resolved.source,
    exists,
  };
}
