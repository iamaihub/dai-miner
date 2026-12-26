const { contextBridge, ipcRenderer, webFrame } = require('electron');

function setPageZoom(factor) {
  const n = Number(factor);
  if (!Number.isFinite(n)) return;
  try { webFrame.setZoomFactor(Math.min(3, Math.max(0.5, n))); } catch { /* zoom unavailable */ }
}

contextBridge.exposeInMainWorld('daiMinerAPI', {
  setPageZoom,
  onLog: (callback) => {
    ipcRenderer.on('log', (_event, message) => callback(message));
  },
  onStatus: (callback) => {
    ipcRenderer.on('status', (_event, status) => callback(status));
  },
  getLogs: () => ipcRenderer.invoke('get-logs'),
  getStatus: () => ipcRenderer.invoke('get-status'),

  // === New RPC Configuration API ===
  rpc: {
    getNetworksGrouped: () => ipcRenderer.invoke('rpc:get-networks-grouped'),
    getProvidersForNetwork: (networkId) => ipcRenderer.invoke('rpc:get-providers-for-network', networkId),
    previewUrl: (data) => ipcRenderer.invoke('rpc:preview-url', data),
    getCurrentConfig: () => ipcRenderer.invoke('rpc:get-current-config'),
    saveNetworkConfig: (data) => ipcRenderer.invoke('rpc:save-network-config', data),
    bulkApplyEvm: (data) => ipcRenderer.invoke('rpc:bulk-apply-evm', data),

    // Etherscan
    getEtherscanKey: () => ipcRenderer.invoke('rpc:get-etherscan-key'),
    saveEtherscanKey: (key) => ipcRenderer.invoke('rpc:save-etherscan-key', key),
  },

  miner: {
    start: () => ipcRenderer.invoke('miner:start'),
  },

  wallet: {
    // Local IPC only — a private key must never travel over the node's HTTP API.
    revealKey: (address) => ipcRenderer.invoke('wallet:reveal-key', address),
  },

  // External AI providers (Claude, OpenAI, Grok, custom OpenAI-compatible)
  aiProviders: {
    get: () => ipcRenderer.invoke('ai-providers:get'),
    save: (data) => ipcRenderer.invoke('ai-providers:save', data),
    delete: (id) => ipcRenderer.invoke('ai-providers:delete', id),
  },

  // External MCP servers
  mcp: {
    getServers: () => ipcRenderer.invoke('mcp:get-servers'),
    saveServer: (data) => ipcRenderer.invoke('mcp:save-server', data),
    importJson: (jsonText) => ipcRenderer.invoke('mcp:import-json', jsonText),
    deleteServer: (id) => ipcRenderer.invoke('mcp:delete-server', id),
  },

  datasets: {
    pickFile: (options) => ipcRenderer.invoke('datasets:pick-file', options || {}),
  },

  app: {
    restart: () => ipcRenderer.invoke('app:restart'),
  },

  window: {
    setFullScreen: (on) => ipcRenderer.invoke('window:fullscreen', !!on),
    onFullScreen: (cb) => {
      const handler = (_event, on) => cb(!!on);
      ipcRenderer.on('window:fullscreen', handler);
      return () => ipcRenderer.removeListener('window:fullscreen', handler);
    },
  },

  // Explorer is an iframe in the page. The toolbar asks the main process to
  // move that frame because the page cannot read a cross-origin location.
  web: {
    url: () => ipcRenderer.invoke('web:url'),
    go: (url) => ipcRenderer.invoke('web:go', url),
    home: (url) => ipcRenderer.invoke('web:home', url || null),
    back: () => ipcRenderer.invoke('web:back'),
    forward: () => ipcRenderer.invoke('web:forward'),
    reload: () => ipcRenderer.invoke('web:reload'),
    onNavigated: (cb) => {
      const handler = (_event, info) => cb(info);
      ipcRenderer.on('web:navigated', handler);
      return () => ipcRenderer.removeListener('web:navigated', handler);
    },
  },

  onDaiUrl: (cb) => {
    const handler = (_event, url) => cb(url);
    ipcRenderer.on('dai-url', handler);
    return () => ipcRenderer.removeListener('dai-url', handler);
  },

  // Public-job chat encryption (v1 X25519, v2 X25519+ML-KEM-768; see CHAT-CRYPTO.md).
  // For sealing prompts / opening replies when talking to a remote node; the local
  // node already decrypts the owner's own history server-side.
  crypto: {
    seal: (recipientPubB64, plaintext, mlkemPubB64) => ipcRenderer.invoke('crypto:seal', recipientPubB64, plaintext, mlkemPubB64 || null),
    open: (envelope, privateKeyB64, mlkemSeedB64) => ipcRenderer.invoke('crypto:open', envelope, privateKeyB64, mlkemSeedB64 || null),
    deriveKeypair: (secret) => ipcRenderer.invoke('crypto:derive-keypair', secret),
  },

  // QR code generation — delegated to main process (qrcode uses Node fs APIs, not safe in sandbox)
  generateQR: (text, size = 220) => ipcRenderer.invoke('generate-qr', text, size),

  // Custom events from main process
  onEnterOnboardingMode: (callback) => {
    ipcRenderer.on('enter-onboarding-mode', () => callback());
  },
  onShowMainApp: (callback) => {
    ipcRenderer.on('show-main-app', () => callback());
  },
  onSkillRejected: (callback) => {
    ipcRenderer.on('skill-rejected', (_event, data) => callback(data));
  },

  // Onboarding API (top-level)
  onboarding: {
    getStatus: () => ipcRenderer.invoke('onboarding:get-status'),
    getModelOptions: () => ipcRenderer.invoke('onboarding:get-model-options'),
    setModel: (model) => ipcRenderer.invoke('onboarding:set-model', model),
    createDAIWallet: () => ipcRenderer.invoke('onboarding:create-dai-wallet'),
    generateWalletBackupKey: () => ipcRenderer.invoke('onboarding:generate-wallet-backup-key'),
    complete: (data) => ipcRenderer.invoke('onboarding:complete', data),
    reset: () => ipcRenderer.invoke('onboarding:reset'),
  },

  // AI setup (QVAC, in-process)
  setup: {
    check: () => ipcRenderer.invoke('setup:check'),
    install: () => ipcRenderer.invoke('setup:install'),
    pullModel: (model) => ipcRenderer.invoke('setup:pull-model', model),
    onProgress: (cb) => {
      const handler = (_e, msg) => cb(msg);
      ipcRenderer.on('setup:progress', handler);
      return () => ipcRenderer.removeListener('setup:progress', handler);
    },
  },

  // Remote-signer pairing: a site asks, the human here approves, only the
  // signature goes back. The key stays in the main process.
  pair: {
    start:  (uri, walletAddress) => ipcRenderer.invoke('pair:start', uri, walletAddress),
    decide: (id, approved) => ipcRenderer.invoke('pair:decide', id, approved),
    end:    () => ipcRenderer.invoke('pair:end'),
    status: () => ipcRenderer.invoke('pair:status'),
    onRequest: (cb) => {
      const handler = (_e, msg) => cb(msg);
      ipcRenderer.on('pair:request', handler);
      return () => ipcRenderer.removeListener('pair:request', handler);
    },
    onState: (cb) => {
      const handler = (_e, msg) => cb(msg);
      ipcRenderer.on('pair:state', handler);
      return () => ipcRenderer.removeListener('pair:state', handler);
    },
  },
});
