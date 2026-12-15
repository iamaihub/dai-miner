const { WebContentsView, ipcMain } = require('electron');

const EXPLORER_START = 'https://iamai.kg/explorer/';
const EXPLORER_HOME = 'https://iamai.kg/explorer/#home';

// The <webview> tag paints the Explorer and then drops the click, including
// with the GPU off. A child view is a real window surface: its bounds are the
// page, and Home, a published program, and a target=_blank card all receive
// the press. The view is hidden on every other tab so it cannot cover them.
function attachExplorer(mainWindow) {
  let view = null;
  let pending = null;
  let scheduled = false;

  function sendNav(_event, url) {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const wc = view && view.webContents;
    if (!wc || wc.isDestroyed()) return;
    const nav = wc.navigationHistory;
    mainWindow.webContents.send('web:navigated', {
      url: url || wc.getURL(),
      canBack: nav.canGoBack(),
      canForward: nav.canGoForward(),
    });
  }

  function ensure() {
    if (view && !view.webContents.isDestroyed()) return view;
    view = new WebContentsView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition: 'persist:dai-explorer',
      },
    });
    view.setBackgroundColor('#ffffffff');
    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
      // Pinned apps are target=_blank. Open them in this same view.
      if (/^https?:\/\//i.test(url)) {
        setImmediate(() => {
          if (!wc.isDestroyed()) wc.loadURL(url);
        });
      }
      return { action: 'deny' };
    });
    wc.on('did-navigate', sendNav);
    wc.on('did-navigate-in-page', sendNav);
    return view;
  }

  function hide() {
    if (!view || view.webContents.isDestroyed()) return;
    view.setVisible(false);
  }

  function show(bounds) {
    const child = ensure();
    const host = mainWindow.contentView;
    if (!host.children.includes(child)) host.addChildView(child);
    const width = Math.round(Number(bounds.width) || 0);
    const height = Math.round(Number(bounds.height) || 0);
    if (width < 2 || height < 2) {
      child.setVisible(false);
      return;
    }
    child.setBounds({
      x: Math.max(0, Math.round(Number(bounds.x) || 0)),
      y: Math.max(0, Math.round(Number(bounds.y) || 0)),
      width,
      height,
    });
    child.setVisible(true);
    const wc = child.webContents;
    if (!wc.getURL()) wc.loadURL(EXPLORER_START);
  }

  function applyPending() {
    scheduled = false;
    const bounds = pending;
    pending = null;
    if (!mainWindow || mainWindow.isDestroyed() || !bounds) return;
    try {
      if (!bounds.visible) hide();
      else show(bounds);
    } catch (err) {
      console.error('[explorer] bounds', err);
    }
  }

  ipcMain.handle('web:bounds', (_event, bounds) => {
    // Adding the child view inside this call deadlocks the renderer that is
    // waiting for the reply. Apply the latest rectangle after the reply.
    pending = bounds || { visible: false };
    if (!scheduled) {
      scheduled = true;
      setImmediate(applyPending);
    }
    return true;
  });

  ipcMain.handle('web:go', (_event, url) => {
    if (!/^https?:\/\//i.test(String(url || ''))) return false;
    ensure().webContents.loadURL(url);
    return true;
  });

  ipcMain.handle('web:home', () => {
    ensure().webContents.loadURL(EXPLORER_HOME);
    return EXPLORER_HOME;
  });

  ipcMain.handle('web:back', () => {
    const wc = view && view.webContents;
    if (wc && !wc.isDestroyed() && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    return true;
  });

  ipcMain.handle('web:forward', () => {
    const wc = view && view.webContents;
    if (wc && !wc.isDestroyed() && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    return true;
  });

  ipcMain.handle('web:reload', () => {
    const wc = view && view.webContents;
    if (wc && !wc.isDestroyed()) wc.reload();
    return true;
  });

  return {
    hide,
    getView: () => view,
  };
}

module.exports = { attachExplorer, EXPLORER_START, EXPLORER_HOME };
