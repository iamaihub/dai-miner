const { app, BrowserWindow, ipcMain, Menu, globalShortcut, dialog, session } = require('electron');
const { attachExplorer } = require('./explorer-view.cjs');
const path = require('path');
const { pathToFileURL } = require('url');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

// Ubuntu 24.04+ tightens kernel user-namespace restrictions which breaks
// Electron's Zygote sandbox (CLONE_NEWUSER fails with EINVAL). The sandbox
// stays off so the process can start. The Explorer tab is an iframe in this
// page. A separate child view took clicks on large links and missed the
// smaller controls.
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-setuid-sandbox');

// Linux VMs / headless / Iris-Xe-only setups often fail GPU process init
// ("GPU process isn't usable. Goodbye.") — disable HW acceleration entirely.
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-gpu-sandbox');

// Block a second instance of the app — running two miners against the same
// wallet/chain data dir at once causes port conflicts and can corrupt the
// chain/wallet files on disk (two processes writing the same JSON files).
// If we don't get the lock, another instance already owns it: quit immediately
// instead of starting a second miner backend or window.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

function daiUrlFromArgv(argv) {
  return (argv || []).map(String).find(arg => /^dai:\/\//i.test(arg) || /^https:\/\/iamai\.kg\/explorer/i.test(arg)) || '';
}

let pendingDaiUrl = daiUrlFromArgv(process.argv);

function deliverDaiUrl(url) {
  if (!url || !mainWindow || mainWindow.isDestroyed()) {
    if (url) pendingDaiUrl = url;
    return;
  }
  pendingDaiUrl = '';
  mainWindow.webContents.send('dai-url', url);
}

if (process.defaultApp && process.argv.length >= 2) {
  app.setAsDefaultProtocolClient('dai', process.execPath, [path.resolve(process.argv[1])]);
} else {
  app.setAsDefaultProtocolClient('dai');
}

app.on('open-url', (event, url) => {
  event.preventDefault();
  deliverDaiUrl(url);
});

app.on('second-instance', (_event, argv) => {
  const url = daiUrlFromArgv(argv);
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
  if (url) deliverDaiUrl(url);
});

let mainWindow;
let minerNode = null;
let isStartingMiner = false;
const logs = [];

function sendLog(message) {
  logs.push(message);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('log', message);
  }
}

// Optional subsystems (QVAC worker spawn, search, networking) can surface
// async errors with no owner — e.g. a ChildProcess "error" with no listener.
// Without these handlers Electron shows the fatal "A JavaScript error occurred
// in the main process" dialog and the whole miner dies. Log and keep running:
// nothing the miner does (chain writes are atomic) needs a hard abort here.
process.on('uncaughtException', (err) => {
  console.error('[main] Uncaught exception:', err);
  sendLog(`[Error] Uncaught exception: ${err && err.stack ? err.stack : err}`);
});
process.on('unhandledRejection', (reason) => {
  console.error('[main] Unhandled rejection:', reason);
  sendLog(`[Error] Unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`);
});

function isMicPermission(permission) {
  return permission === 'media' || permission === 'microphone' || permission === 'audioCapture';
}

function createWindow() {
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isMicPermission(permission) || permission === 'fullscreen');
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => {
    if (isMicPermission(permission)) return true;
    return permission === 'clipboard-read'
      || permission === 'clipboard-sanitized-write'
      || permission === 'fullscreen'
      || permission === 'pointerLock'
      || permission === 'notifications';
  });

  mainWindow = new BrowserWindow({
    width: 1100,
    height: 720,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: 'DAI Miner',
  });

  // Also remove the window menu on Windows/Linux
  if (process.platform !== 'darwin') {
    mainWindow.setMenu(null);
  }

  mainWindow.loadFile(path.join(__dirname, 'renderer/index.html'));
  const tellFullscreen = (on) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('window:fullscreen', !!on);
  };
  mainWindow.on('enter-full-screen', () => tellFullscreen(true));
  mainWindow.on('leave-full-screen', () => tellFullscreen(false));
  const explorer = attachExplorer(mainWindow);
  mainWindow.on('closed', () => explorer.hide());

  // Enable right-click "Inspect Element" (very useful during development)
  mainWindow.webContents.on('context-menu', (e, params) => {
    const { Menu, MenuItem } = require('electron');
    const menu = new Menu();

    menu.append(new MenuItem({
      label: 'Inspect Element',
      click: () => {
        mainWindow.webContents.inspectElement(params.x, params.y);
      }
    }));

    menu.popup({ window: mainWindow });
  });

  // Intercept in-page navigation away from the local app (markdown links without target="_blank")
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('file://')) {
      event.preventDefault();
      openInAppBrowser(url);
    }
  });

  // Intercept target="_blank" links — open in the same in-app browser instead of a bare BrowserWindow
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith('file://')) {
      openInAppBrowser(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.once('did-finish-load', async () => {
    try {
      const config = loadConfig();

      // Check wallet files on disk — existing wallets mean the user has already set up the miner.
      // Require onboarding ONLY for brand-new installs with no wallets at all.
      const { WalletManager } = await import(pathToFileURL(path.join(__dirname, '../src/wallet/wallet.js')).href);
      const _wm = new WalletManager();
      const existingWallets = _wm.listWallets();
      const hasDAIWallet = !!(config.daiWallet || config.wallet || existingWallets.length > 0);

      // Auto-persist the wallet into config so startMiner() can read it
      if (!config.daiWallet && !config.wallet && existingWallets.length > 0) {
        const dai = existingWallets.find(w => w.startsWith('dai')) || existingWallets[0];
        saveConfig({ daiWallet: dai, wallet: dai });
        config.daiWallet = dai;
        config.wallet    = dai;
      }

      const isOnboarded = !!(config.onboarded && hasDAIWallet) || hasDAIWallet;

      sendLog(`[Startup] onboarded=${!!config.onboarded}, hasDAIWallet=${hasDAIWallet} → isOnboarded=${isOnboarded}`);

      if (isOnboarded) {
        // Warm up the QVAC model before starting the miner (best-effort; it also
        // loads lazily on the first job). QVAC runs in-process — no Ollama.
        const model = config.model || 'qwen3-1.7b';
        await warmUpQvacModel(model);

        startMiner();
        // Tell the renderer to show the main miner UI (authoritative from main process)
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('show-main-app');
          }
        }, 150);
      } else {
        sendLog('Waiting for onboarding to complete...');
        // Tell the renderer to show the onboarding wizard
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('enter-onboarding-mode');
          }
        }, 300);
      }
    } catch (e) {
      // Do NOT blindly start the miner here — it can cause double-starts and port conflicts.
      // Just log and let the renderer decide (it will usually show onboarding).
      sendLog('Error during startup check: ' + e.message);
      console.error('Startup check failed:', e);
    }
  });
}

async function startMiner() {
  // Prevent double-start (this is the main guard)
  // Also guard while an async start is in progress (prevents races during dynamic import etc.)
  if (minerNode || isStartingMiner) {
    sendLog('Miner is already running or starting — ignoring duplicate start request.');
    return;
  }
  isStartingMiner = true;

  try {
    sendLog('Starting DAI Miner Node...');

    const fs = require('fs');
    const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

    let config = {};
    if (fs.existsSync(CONFIG_PATH)) {
      config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } else {
      sendLog('No config found at ~/.dai-miner/config.json');
    }

    if (config.walletBackupKey) {
      process.env.DAI_WALLET_KEY = config.walletBackupKey;
    }

    // Dynamically import the ESM miner module
    const minerModule = await import(pathToFileURL(path.join(__dirname, '../src/miner-node.js')).href);
    const { DAIMinerNode } = minerModule;

    minerNode = new DAIMinerNode(config);

    // Forward skill rejection events to the renderer as a modal popup
    minerNode.onSkillRejectedHook = ({ skillId, reason, issues }) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('skill-rejected', { skillId, reason, issues });
      }
    };

    // Capture logs
    const originalLog = console.log;
    const originalError = console.error;

    // Patterns that are noisy and add no value for the user
    const SUPPRESS = [
      /common_init_result:.*logit bias/,   // llama.cpp token-suppression internals
      /^\[PoW\] Mining block #\d+ attempt/, // PoW progress (only final result matters)
    ];
    const shouldSuppress = (msg) => SUPPRESS.some(re => re.test(msg));

    console.log = (...args) => {
      const msg = args.join(' ');
      if (!shouldSuppress(msg)) sendLog(msg);
      originalLog.apply(console, args);
    };

    console.error = (...args) => {
      const msg = '[ERROR] ' + args.join(' ');
      if (!shouldSuppress(msg)) sendLog(msg);
      originalError.apply(console, args);
    };

    const originalWarn = console.warn;
    console.warn = (...args) => {
      const msg = '[WARN] ' + args.join(' ');
      if (!shouldSuppress(msg)) sendLog(msg);
      originalWarn.apply(console, args);
    };

    await minerNode.start();
    sendLog('Miner started successfully.');

    // Send periodic status
    setInterval(() => {
      sendStatusUpdate();
    }, 2500);

    sendStatusUpdate();

  } catch (err) {
    const hint = err?.code === 'MINER_LOCK_CONFLICT'
      ? ' Stop any other miner (CLI or a previous app instance) and try again.'
      : '';
    sendLog('Failed to start miner: ' + err.message + hint);
    console.error(err);
    // Reset so a future retry can work (e.g. after killing the conflicting process)
    minerNode = null;
  } finally {
    isStartingMiner = false;
  }
}

function sendStatusUpdate() {
  if (!minerNode || !mainWindow || mainWindow.isDestroyed()) return;

  try {
    const daiWallet = minerNode.config?.daiWallet || minerNode.config?.wallet;
    let daiBalance = 0;

    if (daiWallet && minerNode.walletManager) {
      daiBalance = minerNode.walletManager.getBalance(daiWallet);
    }

    const status = {
      wallet: daiWallet,
      daiWallet: daiWallet,
      daiBalance: daiBalance,
      balance: daiBalance,
      chainHeight: minerNode.chain ? minerNode.chain.length - 1 : 0,
      reputation: minerNode.reputation || 1.0,
      qualityStats: minerNode.qualityStats || {},
      walletApiPort: minerNode.config?.walletApiPort || 3456,
      peers: (minerNode.peers || []).length,
      model: minerNode.config?.model || null,
      inferenceMode: minerNode.config?.inferenceMode || 'AUTO',
    };

    mainWindow.webContents.send('status', status);
  } catch (e) {}
}

app.whenReady().then(() => {
  // Remove the default application menu (File, Edit, View, Window, Help, etc.)
  Menu.setApplicationMenu(null);

  // Register DevTools shortcut (works even without menu bar)
  globalShortcut.register('CommandOrControl+Shift+I', () => {
    const win = BrowserWindow.getFocusedWindow();
    if (win) {
      win.webContents.toggleDevTools();
    }
  });

  // Also allow F12 as alternative
  globalShortcut.register('F12', () => {
    const win = BrowserWindow.getFocusedWindow();
    if (win) {
      win.webContents.toggleDevTools();
    }
  });

  createWindow();
  if (pendingDaiUrl) {
    mainWindow.webContents.once('did-finish-load', () => deliverDaiUrl(pendingDaiUrl));
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Open external URLs in a popup browser window with an injected "← DAI Miner" back button
function openInAppBrowser(url) {
  if (!/^https?:\/\//i.test(String(url || ''))) return;
  const popup = new BrowserWindow({
    width: 1100,
    height: 720,
    parent: mainWindow,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
    title: url,
  });

  popup.loadURL(url);

  const injectBackButton = () => {
    popup.webContents.executeJavaScript(`
      (function() {
        if (document.getElementById('__dai_back__')) return;
        const btn = document.createElement('div');
        btn.id = '__dai_back__';
        btn.textContent = '← DAI Miner';
        btn.style.cssText = [
          'position:fixed', 'top:12px', 'left:12px', 'z-index:2147483647',
          'background:#0f172a', 'color:#e2e8f0', 'padding:6px 14px',
          'border-radius:8px', 'font-family:system-ui,sans-serif',
          'font-size:13px', 'font-weight:600', 'cursor:pointer',
          'box-shadow:0 2px 12px rgba(0,0,0,.5)', 'user-select:none',
          'letter-spacing:.01em',
        ].join(';');
        btn.onmouseenter = () => { btn.style.background = '#1e293b'; };
        btn.onmouseleave = () => { btn.style.background = '#0f172a'; };
        btn.onclick = () => window.close();
        document.body.appendChild(btn);
      })();
    `).catch(() => {});
  };

  popup.webContents.on('did-finish-load', injectBackButton);
  popup.webContents.on('did-navigate-in-page', injectBackButton);
}

// Clean up shortcuts when quitting
app.on('will-quit', () => {
  globalShortcut.unregisterAll();

  // Gracefully close the Wallet API server so the port is released
  if (minerNode && minerNode.walletApiServer) {
    try {
      minerNode.walletApiServer.close(() => {
        sendLog('Wallet API server closed.');
      });
    } catch (e) {
      console.error('Error closing Wallet API server:', e);
    }
    minerNode.walletApiServer = null;
  }
});

ipcMain.handle('get-logs', () => logs.slice(-300));

ipcMain.handle('generate-qr', async (_event, text, size = 220) => {
  const QRCode = require('qrcode');
  return QRCode.toDataURL(text, { width: size, margin: 2, color: { dark: '#000', light: '#fff' } });
});

// Public-job chat encryption (same X25519+HKDF+AES-GCM format as the node/SDK/mobile).
// Local desktop usually never needs this — the local node decrypts the owner's own
// history via its API — but it's exposed for talking to a REMOTE node where the app
// must seal outgoing prompts / open sealed replies itself. See CHAT-CRYPTO.md.
async function _chatCrypto() {
  return import(pathToFileURL(path.join(__dirname, '../src/security/chat-crypto.js')).href);
}
ipcMain.handle('crypto:seal', async (_e, recipientPubB64, plaintext, mlkemPubB64) => (await _chatCrypto()).seal(recipientPubB64, plaintext, mlkemPubB64 || null));
ipcMain.handle('crypto:open', async (_e, envelope, privateKeyB64, mlkemSeedB64) => (await _chatCrypto()).open(envelope, privateKeyB64, mlkemSeedB64 || null));
ipcMain.handle('crypto:derive-keypair', async (_e, secret) => (await _chatCrypto()).deriveEncryptionKeypair(secret));
// ── Private key reveal ────────────────────────────────────────────────────────
// Local IPC only, never over the node's HTTP API — a key must not be reachable
// from anything but this process. The renderer gates it behind a confirm.
//
// The failure path matters as much as the success path. Wallets are sealed with
// ~/.dai-miner/.wallet-key (or DAI_WALLET_KEY when set), and if that secret is
// not the one they were sealed with, nothing here can open them. Until now that
// surfaced only as "no private key on this node" at signing time, long after the
// fact, so this reports it directly and by name.
async function _walletCrypto() {
  return import(pathToFileURL(path.join(__dirname, '../src/security/wallet-crypto.js')).href);
}

ipcMain.handle('wallet:reveal-key', async (_e, address) => {
  const addr = String(address || '').trim();
  if (!/^dai[0-9a-f]{40}$/i.test(addr)) return { ok: false, reason: 'bad-address', message: 'Not a DAI address.' };

  const file = path.join(os.homedir(), '.dai-miner', 'wallets', `${addr}.json`);
  if (!fs.existsSync(file)) {
    return { ok: false, reason: 'not-found', message: `No wallet file for ${addr} on this node.` };
  }

  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) { return { ok: false, reason: 'unreadable', message: `Wallet file is unreadable: ${err.message}` }; }

  if (!raw.encrypted) {
    const plain = raw.privateKey || raw.signingPrivateKey;
    return plain
      ? { ok: true, privateKey: plain, sealed: false }
      : { ok: false, reason: 'no-key', message: 'This wallet file holds only a public key (externally registered).' };
  }

  const { unsealWalletData } = await _walletCrypto();
  const data = unsealWalletData(raw);
  const plain = data.privateKey || data.signingPrivateKey;
  if (plain) return { ok: true, privateKey: plain, sealed: true };

  const hasEnc = !!(raw.privateKeyEnc || raw.signingPrivateKeyEnc);
  return {
    ok: false,
    reason: hasEnc ? 'sealed-wrong-key' : 'no-key',
    message: hasEnc
      ? 'This wallet is encrypted with a key this node does not have, so it cannot be opened here.\n\n'
        + 'The key material is still in the file — what is missing is the secret that unseals it. '
        + 'That secret is DAI_WALLET_KEY if it was set when the wallet was created, otherwise '
        + '~/.dai-miner/.wallet-key. Restore the original and it will open.'
      : 'This wallet file holds only a public key (externally registered), so there is no private key here to show.',
  };
});

// ── Remote signer pairing ─────────────────────────────────────────────────────
// Lets aist.exchange (or any site) ask this node to sign a P2P action. The
// browser never holds a DAI key; it sends a request, the human approves it here,
// and only the signature goes back. Same engine the CLI signer uses, so there is
// one implementation of the protocol rather than two.
function _pairSigner() {
  return import(pathToFileURL(path.join(__dirname, '../scripts/pair-signer.js')).href);
}

let pairSession = null;          // at most one live session
let pairPending = new Map();     // requestId -> resolve(boolean)

ipcMain.handle('pair:start', async (_e, uri, walletAddress) => {
  if (pairSession) return { error: 'a session is already active — end it first' };
  const mod = await _pairSigner();

  let parsed;
  try {
    parsed = mod.parseUri(uri);     // reject a bad link before touching any key
  } catch (err) {
    return { error: `not a valid pairing link: ${err.message}` };
  }

  let identity;
  try {
    identity = walletAddress
      ? await mod.identityFromWallet(walletAddress)
      : mod.identityFromSeed(undefined);
  } catch (err) {
    return { error: err.message };
  }

  const session = new mod.SignerSession({
    uri,
    identity,
    // Hold each request until the renderer reports a human decision.
    onRequest: (req) => new Promise((resolve) => {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      pairPending.set(id, resolve);
      mainWindow?.webContents.send('pair:request', { id, req });
    }),
  });

  try {
    // The relay needs our public key on file before it will accept signatures.
    await mod.registerKey(parsed.relay, identity);
    await session.hello('DAI Miner desktop');
  } catch (err) {
    return { error: `pairing failed: ${err.message}` };
  }

  pairSession = session;
  // serve() loops until revoked; running it unawaited keeps the IPC call from
  // blocking for the life of the session.
  session.serve()
    .catch((err) => mainWindow?.webContents.send('pair:state', { state: 'error', message: err.message }))
    .finally(() => {
      if (pairSession === session) pairSession = null;
      mainWindow?.webContents.send('pair:state', { state: 'ended' });
    });

  return { ok: true, address: identity.address, relay: parsed.relay };
});

ipcMain.handle('pair:decide', (_e, id, approved) => {
  const resolve = pairPending.get(id);
  if (!resolve) return { error: 'that request already expired' };
  pairPending.delete(id);
  resolve(!!approved);
  return { ok: true };
});

ipcMain.handle('pair:end', async () => {
  const session = pairSession;
  pairSession = null;
  // Deny anything still waiting rather than leaving the browser hanging.
  for (const resolve of pairPending.values()) { try { resolve(false); } catch { /* */ } }
  pairPending.clear();
  try { await session?.revoke(); } catch { /* already gone */ }
  return { ok: true };
});

ipcMain.handle('pair:status', () => ({
  active: !!pairSession,
  address: pairSession?.id?.address || null,
}));

ipcMain.handle('get-status', () => {
  if (!minerNode) return null;

  const wallet = minerNode.config?.wallet;
  let balance = 0;
  if (wallet && minerNode.walletManager) {
    balance = minerNode.walletManager.getBalance(wallet);
  }

  console.log(balance)

  return {
    wallet,
    balance,
    chainHeight: minerNode.chain ? minerNode.chain.length - 1 : 0,
    reputation: minerNode.reputation || 1.0,
    qualityStats: minerNode.qualityStats || {},
  };
});

// =====================================================
// RPC Configuration IPC (for Settings UI)
// =====================================================

async function getRpcModule() {
  const { pathToFileURL } = require('url');
  const rpcModule = await import(pathToFileURL(path.join(__dirname, '../src/rpc/index.js')).href);
  return rpcModule;
}

ipcMain.handle('rpc:get-networks-grouped', async () => {
  const rpc = await getRpcModule();
  return rpc.getNetworksGrouped();
});

ipcMain.handle('rpc:get-providers-for-network', async (_event, networkId) => {
  const rpc = await getRpcModule();
  return rpc.getProvidersForNetwork(networkId);
});

ipcMain.handle('rpc:preview-url', async (_event, { networkId, providerId, apiKey }) => {
  const rpc = await getRpcModule();
  return rpc.previewRpcUrl(networkId, providerId, apiKey);
});

ipcMain.handle('rpc:get-current-config', async () => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');
  if (!fs.existsSync(CONFIG_PATH)) return { rpc: {}, rpcOverrides: {} };
  const fullConfig = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return {
    rpc: fullConfig.rpc || {},
    rpcOverrides: fullConfig.rpcOverrides || {},
  };
});

ipcMain.handle('rpc:save-network-config', async (_event, { networkId, provider, apiKey }) => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');
  
  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  if (!config.rpc) config.rpc = {};

  config.rpc[networkId] = { provider, apiKey };

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true };
});

ipcMain.handle('rpc:bulk-apply-evm', async (_event, { provider, apiKey }) => {
  const fs = require('fs');
  const { pathToFileURL } = require('url');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

  const rpcModule = await import(pathToFileURL(path.join(__dirname, '../src/rpc/index.js')).href);
  const { EVM_CHAIN_IDS, bulkApplyProvider } = rpcModule;

  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }

  config.rpc = bulkApplyProvider(config.rpc || {}, EVM_CHAIN_IDS, provider, apiKey);

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true, appliedTo: EVM_CHAIN_IDS.length };
});

// --- Etherscan API Key ---
ipcMain.handle('rpc:get-etherscan-key', async () => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');
  if (!fs.existsSync(CONFIG_PATH)) return '';
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return config.etherscanApiKey || '';
});

ipcMain.handle('rpc:save-etherscan-key', async (_event, apiKey) => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }

  config.etherscanApiKey = apiKey || '';

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true };
});

// =====================================================
// External AI Providers (Claude / OpenAI / Grok / Gemini / DeepSeek / Alisa / custom)
// =====================================================

ipcMain.handle('ai-providers:get', async () => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');
  if (!fs.existsSync(CONFIG_PATH)) return {};
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return config.aiProviders || {};
});

ipcMain.handle('ai-providers:save', async (_event, { id, apiKey, model, baseUrl, enabled, folderId }) => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  if (!config.aiProviders) config.aiProviders = {};

  config.aiProviders[id] = {
    apiKey: apiKey || '',
    model: model || '',
    baseUrl: baseUrl || '',
    enabled: !!enabled,
    folderId: folderId || '',
  };

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true };
});

ipcMain.handle('ai-providers:delete', async (_event, id) => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  if (config.aiProviders) delete config.aiProviders[id];

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true };
});

// =====================================================
// External MCP Servers (standard mcpServers object format)
// =====================================================

function _normalizeMcpConfig(raw) {
  if (!raw) return {};
  // Legacy array: [{ id, name, url, apiKey, enabled }]
  if (Array.isArray(raw)) {
    const out = {};
    for (const s of raw) {
      const id = s.id || s.name || crypto.randomUUID();
      out[id] = {
        command: s.command || 'npx',
        args: s.args || (s.url ? ['-y', s.url] : []),
        env: s.env || (s.apiKey ? { API_KEY: s.apiKey } : {}),
        disabled: s.enabled === false,
      };
    }
    return out;
  }
  if (typeof raw === 'object') return raw;
  return {};
}

function _mcpListFromConfig(config) {
  const map = _normalizeMcpConfig(config.mcpServers);
  return Object.entries(map).map(([id, entry]) => ({
    id,
    name: id,
    command: entry.command || '',
    args: Array.isArray(entry.args) ? entry.args : [],
    env: entry.env && typeof entry.env === 'object' ? entry.env : {},
    url: entry.url || '',
    apiKey: entry.apiKey || '',
    headers: entry.headers && typeof entry.headers === 'object' ? entry.headers : {},
    enabled: entry.disabled !== true,
  }));
}

ipcMain.handle('datasets:pick-file', async (_event, options = {}) => {
  const parent = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0];
  const title = typeof options?.title === 'string' && options.title ? options.title : 'Add a dataset file';
  const filters = Array.isArray(options?.filters) && options.filters.length
    ? options.filters
    : [
      { name: 'Tables and text', extensions: ['csv', 'tsv', 'xlsx', 'json', 'jsonl', 'txt'] },
      { name: 'All files', extensions: ['*'] },
    ];
  const result = await dialog.showOpenDialog(parent, {
    title,
    properties: ['openFile'],
    filters,
  });
  if (result.canceled || !result.filePaths?.length) return null;
  return result.filePaths[0];
});

ipcMain.handle('mcp:get-servers', async () => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');
  if (!fs.existsSync(CONFIG_PATH)) return [];
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  return _mcpListFromConfig(config);
});

ipcMain.handle('mcp:save-server', async (_event, { id, name, command, args, env, url, apiKey, headers, enabled }) => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  const map = _normalizeMcpConfig(config.mcpServers);
  const serverId = (id || name || '').trim() || crypto.randomUUID();
  const entry = {
    args: Array.isArray(args) ? args : [],
    env: env && typeof env === 'object' ? env : {},
  };
  if (command) entry.command = command;
  else if (!url) entry.command = 'npx';
  if (url) entry.url = url;
  if (apiKey) entry.apiKey = apiKey;
  if (headers && typeof headers === 'object' && !Array.isArray(headers)) entry.headers = headers;
  if (enabled === false) entry.disabled = true;
  else delete entry.disabled;
  map[serverId] = entry;
  config.mcpServers = map;

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true, server: { id: serverId, name: serverId, command: entry.command || '', args: entry.args, env: entry.env, url: entry.url || '', headers: entry.headers || {}, enabled: enabled !== false } };
});

ipcMain.handle('mcp:import-json', async (_event, jsonText) => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');
  let parsed;
  try {
    parsed = JSON.parse(jsonText || '{}');
  } catch (e) {
    return { success: false, error: 'Invalid JSON: ' + e.message };
  }
  const incoming = parsed.mcpServers && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : parsed;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return { success: false, error: 'Expected { "serverId": { "command", "args", "env" } } object' };
  }

  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  const map = _normalizeMcpConfig(config.mcpServers);
  for (const [id, entry] of Object.entries(incoming)) {
    map[id] = entry;
  }
  config.mcpServers = map;
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true, count: Object.keys(incoming).length };
});

ipcMain.handle('mcp:delete-server', async (_event, id) => {
  const fs = require('fs');
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

  let config = {};
  if (fs.existsSync(CONFIG_PATH)) {
    config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  }
  const map = _normalizeMcpConfig(config.mcpServers);
  delete map[id];
  config.mcpServers = map;

  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  return { success: true };
});

// =====================================================
// Onboarding IPC
// =====================================================

const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');

function loadConfig() {
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    }
  } catch {}
  return {};
}

function saveConfig(partial) {
  const current = loadConfig();
  const updated = { ...current, ...partial };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(updated, null, 2));
  return updated;
}

ipcMain.handle('onboarding:get-status', async () => {
  const config = loadConfig();

  // Load WalletManager to check for actual wallet files on disk
  const { WalletManager } = await import('../src/wallet/wallet.js');
  const wm = new WalletManager();
  const existingWallets = wm.listWallets();

  const hasDAIWalletOnDisk = existingWallets.length > 0;
  const hasDAIWalletInConfig = !!config.daiWallet;

  const hasDAIWallet = hasDAIWalletOnDisk || hasDAIWalletInConfig;

  // If we have wallets on disk but none recorded in config, pick the first one
  // and persist it so future runs remember it.
  let daiWallet = config.daiWallet;
  if (!daiWallet && hasDAIWalletOnDisk) {
    daiWallet = existingWallets[0];
    saveConfig({ daiWallet });
  }

  // Consider fully onboarded if config says so AND we have a dai wallet (in config or on disk)
  const isFullyOnboarded = !!(config.onboarded && hasDAIWallet);

  return {
    onboarded: isFullyOnboarded,
    hasDAIWallet,
    daiWallet: daiWallet || null,
  };
});

// Hardware-aware model options for the first-run "which LLM to download" step.
ipcMain.handle('onboarding:get-model-options', async () => {
  const { getModelOptions, describeHardware } = await import(
    pathToFileURL(path.join(__dirname, '../src/setup/model-picker.js')).href);
  const opts = getModelOptions();
  return {
    hardwareSummary: describeHardware(opts.hardware),
    hardware: opts.hardware,
    recommended: opts.recommended,
    categories: opts.categories,
    options: opts.options,
  };
});

// Persist the chosen model and mark the picker done.
ipcMain.handle('onboarding:set-model', async (_event, model) => {
  if (!model || typeof model !== 'string') return { ok: false, error: 'invalid model' };
  saveConfig({ model, modelSelected: true });
  return { ok: true, model };
});

ipcMain.handle('onboarding:create-dai-wallet', async () => {
  // Dynamic import because src/wallet/wallet.js is an ES Module
  const { WalletManager } = await import('../src/wallet/wallet.js');
  const wm = new WalletManager();

  // Check if one already exists
  const existing = wm.listWallets();
  if (existing.length > 0) {
    const wallet = wm.loadWallet(existing[0]);
    return {
      address: wallet.address,
      publicKey: wallet.publicKey,
      privateKey: wallet.privateKey,
      alreadyExisted: true,
    };
  }

  const wallet = wm.createWallet();
  return {
    address: wallet.address,
    publicKey: wallet.publicKey,
    privateKey: wallet.privateKey,
    alreadyExisted: false,
  };
});

ipcMain.handle('onboarding:generate-wallet-backup-key', async () => {
  const crypto = require('crypto');
  const walletBackupKey = crypto.randomBytes(32).toString('base64url');

  saveConfig({ walletBackupKey });
  process.env.DAI_WALLET_KEY = walletBackupKey;

  const { WalletManager } = await import(pathToFileURL(path.join(__dirname, '../src/wallet/wallet.js')).href);
  const { resetKeyCache } = await import(pathToFileURL(path.join(__dirname, '../src/security/wallet-crypto.js')).href);
  resetKeyCache();

  const wm = new WalletManager();
  for (const addr of wm.listWallets()) {
    const w = wm.loadWallet(addr);
    // Skip wallets whose keys did not open: re-sealing them would write no key at all.
    if (w && (w.privateKey || w.signingPrivateKey || !wm.hasSealedKey(addr))) wm.saveWallet(w);
  }

  return { walletBackupKey };
});

ipcMain.handle('onboarding:complete', async (_event, data) => {
  const { daiWallet, ...rest } = data || {};

  const updated = saveConfig({
    daiWallet: daiWallet || null,
    onboarded: true,
    wallet: daiWallet || null,
    ...rest,
  });

  return { success: true, config: updated };
});

// Developer helper: reset onboarding
ipcMain.handle('onboarding:reset', async () => {
  const CONFIG_PATH = path.join(os.homedir(), '.dai-miner', 'config.json');
  
  if (fs.existsSync(CONFIG_PATH)) {
    const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    delete config.onboarded;
    delete config.daiWallet;
    delete config.solanaAddress;
    // Keep rpc settings by default, but remove onboarded flag
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  }
  return { success: true, message: 'Onboarding reset. Restart the app.' };
});

ipcMain.handle('window:fullscreen', (_event, on) => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.setFullScreen(!!on);
  return mainWindow.isFullScreen();
});

ipcMain.handle('miner:start', async () => {
  // Always delegate to startMiner() — it has robust guards against duplicates and races
  startMiner();
  return { started: true };
});

ipcMain.handle('app:restart', async () => {
  app.relaunch();
  app.quit();
});

// ── AI setup / downloads (QVAC in-process; no Ollama) ────────────────────────

const { execFile, spawn: spawnProc } = require('child_process');
const https = require('https');
const { withRetry } = require('../src/lib/retry.cjs');

/**
 * Download a URL to `dest` with HTTP range-resume support: if a partial file
 * already exists we ask the server to continue from where it stopped, so a
 * dropped connection doesn't throw away megabytes already on disk. Follows
 * redirects. Resolves when the file is fully written.
 */
function downloadWithResume(url, dest, { onProgress } = {}) {
  return new Promise((resolve, reject) => {
    let startAt = 0;
    try { if (fs.existsSync(dest)) startAt = fs.statSync(dest).size; } catch {}

    const headers = startAt > 0 ? { Range: `bytes=${startAt}-` } : {};
    const req = https.get(url, { headers }, (res) => {
      const { statusCode } = res;

      // Follow redirects (CDN edge → blob storage).
      if ([301, 302, 303, 307, 308].includes(statusCode) && res.headers.location) {
        res.resume();
        downloadWithResume(res.headers.location, dest, { onProgress }).then(resolve, reject);
        return;
      }
      // 416 = range past EOF → the file is already complete.
      if (statusCode === 416) { res.resume(); resolve(); return; }
      if (statusCode !== 200 && statusCode !== 206) {
        res.resume();
        reject(new Error(`HTTP ${statusCode}`));
        return;
      }

      // 206 honours our Range → append; 200 means the server ignored it → restart.
      const append = statusCode === 206 && startAt > 0;
      const file = fs.createWriteStream(dest, { flags: append ? 'a' : 'w' });
      const total = parseInt(res.headers['content-length'] || '0', 10) + (append ? startAt : 0);
      let received = append ? startAt : 0;
      res.on('data', (chunk) => {
        received += chunk.length;
        if (onProgress && total) onProgress(Math.min(100, Math.round((received / total) * 100)));
      });
      res.pipe(file);
      file.on('error', reject);
      file.on('finish', () => file.close((err) => (err ? reject(err) : resolve())));
    });
    req.on('error', reject);
    req.setTimeout(60000, () => req.destroy(new Error('download timed out')));
  });
}

function sendSetupProgress(msg) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('setup:progress', msg);
  }
}

// Warm up the QVAC model in-process. The miner node runs in this same process
// (imported by startMiner), so this loads the weights the miner will use. The
// qvac-models loader logs download progress via console → captured to the UI.
// Non-fatal: on failure the model loads lazily on the first job.
async function warmUpQvacModel(model = 'qwen3-1.7b') {
  sendSetupProgress({ status: 'pulling', message: `Preparing model ${model}…`, model });
  sendLog(`[Setup] Preparing QVAC model (${model})...`);
  let progressPoll = null;
  try {
    process.env.QVAC_DEFAULT_MODEL = model;
    const realDAIUrl = pathToFileURL(path.join(__dirname, '../src/compute/adapters/real-dai.js')).href;
    const { getQvacModels } = await import(realDAIUrl);
    const qvac = await getQvacModels();
    if (!qvac || !qvac.ENABLED) {
      sendSetupProgress({ status: 'ready', message: 'Inference ready (QVAC).', model });
      return { ok: true };
    }
    // Relay real download percentage to the renderer's progress bar.
    if (typeof qvac.downloadStatus === 'function') {
      progressPoll = setInterval(() => {
        try {
          const d = qvac.downloadStatus(model);
          if (d && d.state === 'downloading' && d.pct != null) {
            sendSetupProgress({ status: 'pulling', message: `Downloading ${model}… ${d.pct}%`, pct: d.pct, model });
          }
        } catch { /* tracker unavailable — bar just stays indeterminate */ }
      }, 750);
    }
    await ((typeof qvac.downloadModel === 'function') ? qvac.downloadModel(model) : qvac.getModelId(model));
    sendSetupProgress({ status: 'ready', message: `${model} ready.`, model });
    sendLog(`[Setup] ✓ QVAC model ${model} ready.`);
    return { ok: true };
  } catch (e) {
    // Attach an actionable hint for the known platform-specific failure modes so
    // the renderer's alert tells the user what to actually do.
    let hint = '';
    // The SDK nests the real failure (worker exit + stderr tail) in error.cause —
    // without walking it the dialog shows only the generic 30s-timeout text.
    const chain = [];
    for (let err = e, depth = 0; err && depth < 4; err = err.cause, depth++) {
      chain.push(String(err.message || err));
    }
    const msg = chain.join(' ← ');
    if (/ENOTDIR|ENOENT.*app\.asar/i.test(msg)) {
      hint = ' [Packaging: native runtime stuck inside app.asar — update the app to v0.4.13+ which unpacks it.]';
    } else if (/EACCES/i.test(msg) && /\bbare\b|bare-runtime/i.test(msg)) {
      hint = ' [The bundled inference worker binary is not executable — a packaging defect in this build. Update the app to v0.4.22+.]';
    } else if (/RPC initialization timed out|worker process/i.test(msg)) {
      if (process.platform === 'win32') {
        hint = ' [The inference worker did not start. Update the app to v0.4.22+ (fixes the packaged worker launch); if it persists, check that antivirus is not blocking bare.exe and that the Microsoft Visual C++ Redistributable is installed (https://aka.ms/vs/17/release/vc_redist.x64.exe).]';
      } else if (process.platform === 'darwin') {
        hint = ' [The inference worker did not start. Update the app to v0.4.22+ (fixes the packaged worker on macOS); if it persists, clear the quarantine flag with:  xattr -cr /Applications/DAI-Miner.app  and reopen the app.]';
      } else {
        hint = ' [The inference worker did not start. Update the app to v0.4.22+ (fixes the packaged worker on Linux).]';
      }
    } else if (process.platform === 'win32' && /vulkan|vk[A-Z]|no compatible device|gpu.*not.*found/i.test(msg)) {
      hint = ' [Windows: the Vulkan runtime looks missing — update your GPU driver (Vulkan ships with NVIDIA/AMD/Intel drivers), then restart the app.]';
    } else if (process.platform === 'win32' && /specified module could not be found|0xc0000135|dll/i.test(msg)) {
      hint = ' [Windows: a required DLL is missing — install the Microsoft Visual C++ Redistributable from https://aka.ms/vs/17/release/vc_redist.x64.exe and restart.]';
    } else if (/fetch failed|network|ETIMEDOUT|ECONNRESET/i.test(msg)) {
      hint = ' [Network: the model registry/blob store was unreachable — check connectivity and retry.]';
    }
    sendSetupProgress({ status: 'error', message: `Model download failed: ${msg}${hint}`, model });
    sendLog(`[Setup] ⚠️ QVAC warm-up failed: ${msg}${hint}\n${e.stack || ''}`);
    return { ok: false, error: msg + hint };
  } finally {
    if (progressPoll) clearInterval(progressPoll);
  }
}

// ── QVAC AI-setup IPC (no Ollama; model loads in-process) ────────────────────

// Report inference readiness. Nothing to install — QVAC runs in-process — so we
// just say whether the default model is already loaded.
ipcMain.handle('setup:check', async () => {
  try {
    const model = process.env.QVAC_DEFAULT_MODEL || 'qwen3-1.7b';
    const realDAIUrl = pathToFileURL(path.join(__dirname, '../src/compute/adapters/real-dai.js')).href;
    const { getQvacModels } = await import(realDAIUrl);
    const qvac = await getQvacModels();
    const st = qvac && typeof qvac.status === 'function' ? qvac.status() : { loaded: [] };
    return { running: true, inPath: true, ready: (st.loaded || []).length > 0, model, models: st.loaded || [] };
  } catch (e) {
    return { running: true, inPath: true, ready: false, models: [], error: e.message };
  }
});

// Nothing to install — QVAC is an in-process npm dependency.
ipcMain.handle('setup:install', async () => ({ ok: true }));

// "Pull" == warm up the QVAC model (download + load) with progress.
ipcMain.handle('setup:pull-model', async (_event, model = 'qwen3-1.7b') => {
  return warmUpQvacModel(model);
});
