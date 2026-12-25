const { ipcMain, webFrameMain } = require('electron');

const EXPLORER_START = 'http://127.0.0.1:3456/explorer/';
const EXPLORER_HOME = 'http://127.0.0.1:3456/explorer/#home';
const FRAME_NAME = 'dai-explorer';

// A native child view took the click for a large link and missed the smaller
// controls (mode, search, cards, home, full screen): its hit target and the
// painted page were not the same place. The Explorer is an iframe in this
// window, so those controls use the same hit testing as the toolbar.

// Pinned cards are target=_blank and rel=noreferrer, so the host cannot tell
// which frame opened them. Keep that navigation in this same frame. Chat
// links still open through the host window handler.
const SAME_FRAME = `(function () {
  if (window.__daiSameFrame) return true;
  window.__daiSameFrame = true;
  document.addEventListener('click', function (event) {
    var node = event.target;
    if (node && node.nodeType !== 1) node = node.parentElement;
    var link = node && node.closest ? node.closest('a[target]') : null;
    if (!link) return;
    var target = String(link.getAttribute('target') || '').toLowerCase();
    if (target !== '_blank' && target !== '_new') return;
    var href = link.href;
    if (!/^https?:\\/\\//i.test(href)) return;
    event.preventDefault();
    location.href = href;
  }, true);
  var nativeOpen = window.open;
  window.open = function (url, target) {
    var name = String(target || '').toLowerCase();
    if ((name === '_blank' || name === '_new') && /^https?:\\/\\//i.test(String(url || ''))) {
      location.href = url;
      return null;
    }
    return nativeOpen.apply(this, arguments);
  };
  return true;
})()`;

function attachExplorer(mainWindow) {
  let trackedId = 0;
  let lastUrl = '';
  const ids = { processId: 0, routingId: 0 };

  function frameOf(processId, routingId) {
    try {
      const frame = webFrameMain.fromId(processId, routingId);
      if (!frame || frame.isDestroyed()) return null;
      return frame;
    } catch {
      return null;
    }
  }

  function isExplorer(frame) {
    if (!frame || frame.isDestroyed() || !frame.parent) return false;
    if (trackedId && frame.frameTreeNodeId === trackedId) return true;
    if (frame.name !== FRAME_NAME) return false;
    trackedId = frame.frameTreeNodeId;
    return true;
  }

  function currentFrame() {
    const direct = frameOf(ids.processId, ids.routingId);
    if (direct && isExplorer(direct)) return direct;
    const top = mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.mainFrame;
    const children = top && top.frames;
    if (!children) return null;
    for (const child of children) {
      if (!isExplorer(child)) continue;
      ids.processId = child.processId;
      ids.routingId = child.routingId;
      return child;
    }
    return null;
  }

  function publish(url) {
    if (!url || url === 'about:blank') return;
    lastUrl = url;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send('web:navigated', { url });
  }

  function hook(frame) {
    if (!frame || frame.isDestroyed()) return;
    const run = () => {
      if (frame.isDestroyed()) return;
      frame.executeJavaScript(SAME_FRAME).catch(() => {});
    };
    frame.once('dom-ready', run);
    run();
  }

  function note(frame, url) {
    if (!isExplorer(frame)) return;
    ids.processId = frame.processId;
    ids.routingId = frame.routingId;
    publish(url);
    hook(frame);
  }

  const wc = mainWindow.webContents;
  wc.on('did-frame-navigate', (_event, url, _code, _text, isMainFrame, processId, routingId) => {
    if (isMainFrame) return;
    note(frameOf(processId, routingId), url);
  });
  wc.on('did-frame-finish-load', (_event, isMainFrame, processId, routingId) => {
    if (isMainFrame) return;
    const frame = frameOf(processId, routingId);
    if (frame) note(frame, frame.url);
  });
  wc.on('did-navigate-in-page', (_event, url, isMainFrame, processId, routingId) => {
    if (isMainFrame) return;
    const frame = frameOf(processId, routingId);
    if (!frame || !isExplorer(frame)) return;
    ids.processId = frame.processId;
    ids.routingId = frame.routingId;
    publish(url);
  });

  function go(url) {
    if (!/^https?:\/\//i.test(String(url || ''))) return false;
    const frame = currentFrame();
    if (!frame) return false;
    const target = String(url);
    frame.executeJavaScript('location.href = ' + JSON.stringify(target), true).catch(() => {});
    return true;
  }

  ipcMain.handle('web:url', () => lastUrl);
  ipcMain.handle('web:go', (_event, url) => go(url));
  ipcMain.handle('web:home', (_event, url) => go(url || EXPLORER_HOME));
  ipcMain.handle('web:back', () => {
    const frame = currentFrame();
    if (!frame) return false;
    frame.executeJavaScript('history.back()', true).catch(() => {});
    return true;
  });
  ipcMain.handle('web:forward', () => {
    const frame = currentFrame();
    if (!frame) return false;
    frame.executeJavaScript('history.forward()', true).catch(() => {});
    return true;
  });
  ipcMain.handle('web:reload', () => {
    const frame = currentFrame();
    if (!frame) return false;
    try { return frame.reload(); } catch { return false; }
  });

  return {
    hide() {},
    getFrame: currentFrame,
  };
}

module.exports = { attachExplorer, EXPLORER_START, EXPLORER_HOME };
