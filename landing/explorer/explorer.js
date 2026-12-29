/* DAI chain explorer — web build.
 *
 * Mirrors the Electron explorer panel (blocks list, block detail, search by
 * address / tx hash / height) against the same public API, served same-origin
 * through nginx: /api/explorer/* proxies to the node on :3456.
 */
(function () {
  'use strict';

  var DAI = 1e9;                 // μDAI per DAI
  var API = '';                  // same origin; nginx proxies /api/ to the node
  var page = 0;
  var PAGE_SIZE = 20;

  // ── helpers ────────────────────────────────────────────────────────────────
  function $(id) { return document.getElementById(id); }

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function t(key, fallback) {
    try {
      if (window.daiI18n && typeof window.daiI18n.t === 'function') {
        var v = window.daiI18n.t(key);
        if (v && v !== key) return v;
      }
    } catch (e) { /* i18n is optional here */ }
    return fallback;
  }

  function dai(n) {
    var v = Number(n || 0) / DAI;
    return (Math.abs(v) >= 1 ? v.toFixed(4) : v.toFixed(6)).replace(/\.?0+$/, '') || '0';
  }

  /* Block rewards are an object — { proposerReward, workerRewards[], totalNewSupply } —
   * not a scalar. Older blocks may still carry a plain number, so handle both. */
  function rewardTotal(r) {
    if (r == null) return 0;
    if (typeof r === 'number') return r;
    if (typeof r.totalNewSupply === 'number') return r.totalNewSupply;
    var w = Array.isArray(r.workerRewards)
      ? r.workerRewards.reduce(function (s, x) { return s + (Number(x && x.amount) || 0); }, 0)
      : 0;
    return (Number(r.proposerReward) || 0) + w;
  }

  function shortHash(h, n) {
    h = String(h || '');
    n = n || 10;
    return h.length > n * 2 ? h.slice(0, n) + '…' + h.slice(-4) : (h || '—');
  }

  function when(ts) {
    if (!ts) return '—';
    var d = new Date(ts);
    return isNaN(d.getTime()) ? '—' : d.toLocaleString();
  }

  function ago(ts) {
    if (!ts) return '';
    var s = Math.floor((Date.now() - ts) / 1000);
    if (s < 0) return '';
    if (s < 60) return s + 's ago';
    if (s < 3600) return Math.floor(s / 60) + 'm ago';
    if (s < 86400) return Math.floor(s / 3600) + 'h ago';
    return Math.floor(s / 86400) + 'd ago';
  }

  function loading(el, msg) {
    el.innerHTML = '<div class="tree-note muted"><span class="spin"></span> ' + esc(msg || t('exp.loading', 'Loading…')) + '</div>';
  }

  function errorBox(el, msg) {
    el.innerHTML = '<div class="tree-note" style="color:#b91c1c">' + esc(msg) + '</div>';
  }

  function api(path) {
    return fetch(API + path, { headers: { Accept: 'application/json' } }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  // ── tabs ───────────────────────────────────────────────────────────────────
  function showTab(which) {
    var blocks = which === 'blocks';
    $('view-blocks').style.display = blocks ? '' : 'none';
    $('view-result').style.display = blocks ? 'none' : '';
    $('tab-blocks').classList.toggle('active', blocks);
    $('tab-result').classList.toggle('active', !blocks);
    $('tab-blocks').setAttribute('aria-expanded', blocks ? 'true' : 'false');
    $('tab-result').setAttribute('aria-expanded', blocks ? 'false' : 'true');
  }

  var modeName = 'space';

  function showMode(which) {
    if (which === 'human') which = 'apps';
    if (which === 'ai') which = 'data';
    if (which !== 'space' && which !== 'apps' && which !== 'data') which = 'space';
    modeName = which;
    var world = $('exp-space');
    if (world && !world.hidden && which !== 'apps') {
      world.hidden = true;
      if (window.DaiSpace) DaiSpace.stop();
      stopPresence();
    }
    $('exp-constellation').hidden = which !== 'space';
    $('exp-human').hidden = which !== 'apps';
    $('exp-ai').hidden = which !== 'data';
    ['space', 'apps', 'data'].forEach(function (name) {
      var btn = $('mode-' + name);
      if (!btn) return;
      var on = name === which;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.documentElement.classList.toggle('exp-human', which === 'apps');
    document.documentElement.classList.toggle('exp-tab-space', which === 'space');
    var ph = {
      space: ['exp.search.ph.space', 'Search spaces by a dai address or a wallet'],
      apps: ['exp.search.ph.apps', 'Search programs and apps'],
      data: ['exp.search.ph', 'Search by address, tx hash, or block height…'],
    }[which];
    var query = $('q');
    if (query && ph) {
      query.setAttribute('data-i18n-ph', ph[0]);
      query.placeholder = t(ph[0], ph[1]);
    }
    var hint = $('exp-search-hint');
    if (hint) hint.hidden = which !== 'data';
    if (which === 'apps') renderPrograms();
    if (which === 'space' && window.DaiConstellation) {
      DaiConstellation.mount($('exp-sky'));
      DaiConstellation.start();
      requestAnimationFrame(function () { DaiConstellation.redraw(); });
    } else if (window.DaiConstellation) {
      DaiConstellation.stop();
    }
  }

  function fullscreenOn() {
    return document.body.classList.contains('exp-immersive');
  }

  function embeddedHost() {
    try { return window.parent && window.parent !== window; } catch (e) { return true; }
  }

  function askHostFullscreen(on) {
    if (!embeddedHost()) return;
    try { window.parent.postMessage({ type: 'dai-fullscreen', on: !!on }, '*'); } catch (e) {}
  }

  function applyHostFullscreen(on) {
    document.body.classList.toggle('exp-immersive', !!on);
    if (!on) {
      var frame = spaceFrame();
      if (frame) frame.classList.remove('exp-space-fill');
    }
    setFullscreenLabel();
    setSpaceFullscreenLabel();
  }

  function setFullscreenLabel() {
    var btn = $('exp-fullscreen');
    if (!btn) return;
    var on = fullscreenOn();
    btn.setAttribute('data-i18n', on ? 'exp.fullscreen.exit' : 'exp.fullscreen');
    btn.textContent = t(on ? 'exp.fullscreen.exit' : 'exp.fullscreen', on ? 'Exit' : 'Full Screen');
  }

  function enterBrowserFullscreen() {
    var root = document.documentElement;
    var req = root.requestFullscreen || root.webkitRequestFullscreen;
    if (!req) return;
    try {
      var ret = req.call(root);
      if (ret && typeof ret.catch === 'function') ret.catch(function () {});
    } catch (e) { /* immersive layout still hides the chrome */ }
  }

  function redrawSky() {
    requestAnimationFrame(function () {
      if (window.DaiConstellation) DaiConstellation.redraw();
    });
  }

  function leaveSkyFullscreen() {
    document.documentElement.classList.add('exp-sky-window');
    if (fullscreenOn()) toggleFullscreen();
    else askHostFullscreen(false);
    redrawSky();
  }

  function enterSkyFullscreen() {
    document.documentElement.classList.remove('exp-sky-window');
    if (!fullscreenOn()) toggleFullscreen();
    redrawSky();
  }

  function toggleFullscreen() {
    if (embeddedHost()) {
      var next = !fullscreenOn();
      applyHostFullscreen(next);
      askHostFullscreen(next);
      return;
    }
    if (fullscreenOn()) {
      document.body.classList.remove('exp-immersive');
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit && (document.fullscreenElement || document.webkitFullscreenElement)) {
        try {
          var ret = exit.call(document);
          if (ret && typeof ret.catch === 'function') ret.catch(function () {});
        } catch (e) {}
      }
    } else {
      var drawer = document.getElementById('mobile-drawer');
      var burger = document.getElementById('hamburger');
      if (drawer) drawer.classList.remove('open');
      if (burger) burger.classList.remove('open');
      document.body.classList.add('exp-immersive');
      enterBrowserFullscreen();
    }
    setFullscreenLabel();
  }

  function spaceFrame() {
    return $('exp-space');
  }

  function spaceFullscreenOn() {
    var active = document.fullscreenElement || document.webkitFullscreenElement;
    return !!(active && active.id === 'exp-space') || !!(spaceFrame() && spaceFrame().classList.contains('exp-space-fill'));
  }

  function setSpaceFullscreenLabel(on) {
    var btn = $('exp-space-fs');
    if (!btn) return;
    if (on == null) on = spaceFullscreenOn();
    btn.setAttribute('data-i18n', on ? 'exp.fullscreen.exit' : 'exp.fullscreen');
    btn.textContent = t(on ? 'exp.fullscreen.exit' : 'exp.fullscreen', on ? 'Exit' : 'Full Screen');
  }

  function toggleSpaceFullscreen() {
    var frame = spaceFrame();
    if (!frame) return;
    if (embeddedHost()) {
      var next = !spaceFullscreenOn();
      frame.classList.toggle('exp-space-fill', next);
      applyHostFullscreen(next);
      if (next) frame.classList.add('exp-space-fill');
      askHostFullscreen(next);
      return;
    }
    if (spaceFullscreenOn()) {
      frame.classList.remove('exp-space-fill');
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      var active = document.fullscreenElement || document.webkitFullscreenElement;
      if (exit && active && active.id === 'exp-space') {
        try {
          var gone = exit.call(document);
          if (gone && typeof gone.catch === 'function') gone.catch(function () {});
        } catch (e) {}
      }
      setSpaceFullscreenLabel(false);
      return;
    }
    var req = frame.requestFullscreen || frame.webkitRequestFullscreen;
    if (!req) {
      frame.classList.add('exp-space-fill');
      setSpaceFullscreenLabel();
      return;
    }
    try {
      var ret = req.call(frame);
      setSpaceFullscreenLabel(true);
      if (ret && typeof ret.then === 'function') {
        ret.then(function () { setSpaceFullscreenLabel(true); }).catch(function () {
          frame.classList.add('exp-space-fill');
          setSpaceFullscreenLabel(true);
        });
      }
    } catch (e) {
      frame.classList.add('exp-space-fill');
      setSpaceFullscreenLabel(true);
    }
  }

  function onFullscreenChange() {
    if (embeddedHost()) {
      setFullscreenLabel();
      setSpaceFullscreenLabel();
      return;
    }
    var active = document.fullscreenElement || document.webkitFullscreenElement;
    if (!active && fullscreenOn()) {
      document.body.classList.remove('exp-immersive');
      setFullscreenLabel();
    }
    if (!active || active.id !== 'exp-space') {
      var frame = spaceFrame();
      if (frame && active && active.id !== 'exp-space') frame.classList.remove('exp-space-fill');
    }
    setSpaceFullscreenLabel();
  }

  // ── network summary ────────────────────────────────────────────────────────
  function loadStats() {
    // /status carries height, peers and the serving node's wallet in one call.
    api('/status').then(function (s) {
      var h = s.chainHeight != null ? s.chainHeight : s.height;
      if (h != null) $('stat-height').textContent = '#' + h;
      var p = s.peers;
      if (p != null) $('stat-peers').textContent = Array.isArray(p) ? p.length : p;
      var w = s.wallet || s.pohWallet;
      if (w) { $('stat-node').textContent = shortHash(w, 8); $('stat-node').title = w; }
    }).catch(function () {});

    // totalBalances is coin actually held by wallets — the meaningful
    // "circulating" figure. totalMinted includes coinbase dust never credited.
    api('/api/chain/supply-audit').then(function (s) {
      var v = s.totalBalances != null ? s.totalBalances : s.totalMinted;
      if (v != null) $('stat-supply').textContent = dai(v) + ' DAI';
    }).catch(function () {});
  }

  // ── blocks list ────────────────────────────────────────────────────────────
  function loadBlocks() {
    var el = $('view-blocks');
    loading(el);
    api('/api/explorer/blocks?page=' + page + '&limit=' + PAGE_SIZE).then(function (data) {
      var blocks = data.blocks || [];
      if (!blocks.length) {
        el.innerHTML = '<div class="tree-note muted">' + esc(t('exp.noblocks', 'No blocks yet')) + '</div>';
        return;
      }
      var rows = blocks.map(function (b) {
        var rw = rewardTotal(b.reward);
        return '' +
          '<div class="tree-file" data-height="' + esc(b.height) + '">' +
            '<span class="tree-file-glyph" aria-hidden="true"></span>' +
            '<span class="tree-file-name neon mono">#' + esc(b.height) + '</span>' +
            '<span class="tree-file-meta muted mono" title="' + esc(b.miner || '') + '">' +
              esc(shortHash(b.miner, 10)) +
              ' · ' + esc(b.txCount || 0) + ' tx' +
              (b.jobCount ? ' · ' + esc(b.jobCount) + ' job' + (b.jobCount === 1 ? '' : 's') : '') +
              ' · ' + esc(ago(b.timestamp)) +
            '</span>' +
            '<span class="tree-file-reward mono' + (rw > 0 ? ' neon' : ' muted') + '">' +
              (rw > 0 ? '+' + esc(dai(rw)) + ' DAI' : '—') +
            '</span>' +
          '</div>';
      }).join('');

      el.innerHTML =
        '<div class="tree-files">' + rows + '</div>' +
        '<div class="tree-pager">' +
          '<button id="prev" class="xtab px-4 py-2 rounded-[6px] text-[15px]"' + (page === 0 ? ' disabled style="opacity:.45;cursor:default"' : '') + '>← ' + esc(t('exp.newer', 'Newer')) + '</button>' +
          '<span class="muted mono text-[14px]">' + esc(t('exp.page', 'Page')) + ' ' + (page + 1) + '</span>' +
          '<button id="next" class="xtab px-4 py-2 rounded-[6px] text-[15px]">' + esc(t('exp.older', 'Older')) + ' →</button>' +
        '</div>';

      Array.prototype.forEach.call(el.querySelectorAll('[data-height]'), function (card) {
        card.addEventListener('click', function () { viewBlock(card.getAttribute('data-height')); });
      });
      var prev = $('prev'), next = $('next');
      if (prev && page > 0) prev.addEventListener('click', function () { page--; loadBlocks(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
      if (next) next.addEventListener('click', function () { page++; loadBlocks(); window.scrollTo({ top: 0, behavior: 'smooth' }); });
    }).catch(function (e) { errorBox(el, e.message); });
  }

  // ── block detail ───────────────────────────────────────────────────────────
  function viewBlock(height) {
    showTab('result');
    var el = $('view-result');
    loading(el, t('exp.loadingblock', 'Loading block…'));
    api('/api/explorer/block/' + encodeURIComponent(height)).then(function (b) {
      var txs = b.transactions || [];
      var rw = rewardTotal(b.coinbaseReward);
      var workers = (b.coinbaseReward && Array.isArray(b.coinbaseReward.workerRewards)) ? b.coinbaseReward.workerRewards : [];

      var html =
        '<div class="xcard p-5 mb-4">' +
          '<div class="flex items-baseline justify-between mb-3">' +
            '<h2 class="font-display text-[30px] neon">#' + esc(b.height) + '</h2>' +
            '<span class="badge mono">' + esc(when(b.timestamp)) + '</span>' +
          '</div>' +
          '<dl>' +
            kv(t('exp.hash', 'Hash'), '<span class="mono text-[14px]">' + esc(b.hash || '—') + '</span>') +
            kv(t('exp.prev', 'Previous'), '<span class="mono text-[14px]">' + esc(b.previousHash || '—') + '</span>') +
            kv(t('exp.miner', 'Miner'), addrLink(b.minerWallet)) +
            kv(t('exp.reward', 'Reward'), '<span class="mono neon">' + (rw > 0 ? esc(dai(rw)) + ' DAI' : '—') + '</span>') +
            kv(t('exp.difficulty', 'Difficulty'), '<span class="mono">' + esc(b.difficulty != null ? b.difficulty : '—') + '</span>') +
            kv(t('exp.txs', 'Transactions'), '<span class="mono">' + txs.length + '</span>') +
          '</dl>' +
        '</div>';

      if (workers.length) {
        html += '<h3 class="muted text-[15px] mb-2">' + esc(t('exp.workers', 'Worker rewards')) + '</h3><div class="flex flex-col gap-2 mb-4">' +
          workers.map(function (w) {
            return '<div class="xcard p-3 flex justify-between items-center gap-3">' +
              addrLink(w.workerId) +
              '<span class="mono neon text-[15px] shrink-0">+' + esc(dai(w.amount)) + ' DAI</span>' +
            '</div>';
          }).join('') + '</div>';
      }

      if (txs.length) {
        html += '<h3 class="muted text-[15px] mb-2">' + esc(t('exp.txs', 'Transactions')) + '</h3><div class="flex flex-col gap-2">' +
          txs.map(function (tx) {
            return '<div class="xcard p-3">' +
              '<div class="mono text-[13px] neon mb-1">' + esc(tx.hash || tx.txHash || '—') + '</div>' +
              '<div class="flex justify-between items-center gap-3 flex-wrap">' +
                addrLink(tx.from) +
                '<span class="mono text-[15px]">' + esc(dai(tx.amount)) + ' ' + esc(tx.currency || 'DAI') + '</span>' +
                addrLink(tx.to) +
              '</div>' +
            '</div>';
          }).join('') + '</div>';
      }

      el.innerHTML = html;
      bindAddrLinks(el);
    }).catch(function (e) { errorBox(el, e.message); });
  }

  function kv(k, vHtml) {
    return '<div class="kv"><dt>' + esc(k) + '</dt><dd>' + vHtml + '</dd></div>';
  }

  function addrLink(a) {
    if (!a) return '<span class="muted mono text-[14px]">—</span>';
    return '<span class="xlink mono text-[14px]" data-addr="' + esc(a) + '" title="' + esc(a) + '">' + esc(shortHash(a, 12)) + '</span>';
  }

  function bindAddrLinks(root) {
    Array.prototype.forEach.call(root.querySelectorAll('[data-addr]'), function (el) {
      el.addEventListener('click', function () {
        $('q').value = el.getAttribute('data-addr');
        search();
      });
    });
  }

  // ── search ─────────────────────────────────────────────────────────────────
  function search() {
    var q = ($('q').value || '').trim();
    if (!q) return;
    showTab('result');
    var el = $('view-result');
    loading(el, t('exp.searching', 'Searching…'));

    api('/api/explorer/search?q=' + encodeURIComponent(q)).then(function (d) {
      if (d.type === 'block') return viewBlock(d.block.height);

      if (d.type === 'tx') {
        var tx = d.tx, blk = d.block || {};
        el.innerHTML =
          '<div class="xcard p-5">' +
            '<h2 class="font-display text-[26px] mb-3">' + esc(t('exp.tx', 'Transaction')) + '</h2>' +
            '<dl>' +
              kv(t('exp.hash', 'Hash'), '<span class="mono text-[14px]">' + esc(tx.hash || tx.txHash || '—') + '</span>') +
              kv(t('exp.block', 'Block'), '<span class="xlink mono" data-height="' + esc(blk.height) + '">#' + esc(blk.height) + '</span>') +
              kv(t('exp.from', 'From'), addrLink(tx.from)) +
              kv(t('exp.to', 'To'), addrLink(tx.to)) +
              kv(t('exp.amount', 'Amount'), '<span class="mono neon">' + esc(dai(tx.amount)) + ' ' + esc(tx.currency || 'DAI') + '</span>') +
              kv(t('exp.time', 'Time'), '<span class="mono">' + esc(when(blk.timestamp)) + '</span>') +
            '</dl>' +
          '</div>';
        bindAddrLinks(el);
        var bl = el.querySelector('[data-height]');
        if (bl) bl.addEventListener('click', function () { viewBlock(bl.getAttribute('data-height')); });
        return;
      }

      if (d.type === 'address') {
        var entries = d.entries || [];
        var jobs = (d.jobs || []).filter(function (j) {
          return j.mined || (j.verdict && j.verdict !== 'pending' && j.verdict !== 'submitted');
        });

        // Stablecoin holdings, when the address has any.
        var assetRows = '';
        if (d.assets) {
          var tickers = Object.keys(d.assets).filter(function (k) {
            return Number(d.assets[k] && d.assets[k].raw) > 0;
          });
          assetRows = tickers.map(function (k) {
            var a = d.assets[k];
            return '<div class="kv">' +
              '<dt class="mono">' + esc(k) + '</dt>' +
              '<dd class="mono">' + esc(a.display != null ? a.display : a.raw) + '</dd>' +
            '</div>';
          }).join('');
        }

        var html =
          '<div class="xcard p-5 mb-4">' +
            '<div class="muted text-[14px]">' + esc(t('exp.address', 'Address')) + '</div>' +
            '<div class="mono text-[15px] mb-3" style="word-break:break-all">' + esc(d.address) + '</div>' +
            '<div class="flex items-baseline justify-between">' +
              '<span class="muted text-[15px]">' + esc(t('exp.balance', 'Balance')) + '</span>' +
              '<span class="font-display text-[34px] neon mono">' + esc(dai(d.balance)) + ' DAI</span>' +
            '</div>' +
            (assetRows ? '<dl class="mt-3">' + assetRows + '</dl>' : '') +
          '</div>';

        if (jobs.length) {
          html += '<h3 class="muted text-[15px] mb-2">' + esc(t('exp.jobs', 'Completed jobs')) + '</h3><div class="flex flex-col gap-2 mb-4">' +
            jobs.slice(0, 10).map(function (j) {
              return '<div class="xcard p-3">' +
                '<div class="flex justify-between gap-3 flex-wrap">' +
                  '<span class="mono text-[14px] muted">' + esc(j.jobId || j.id || '—') + '</span>' +
                  '<span class="badge">' + esc(j.verdict || (j.mined ? 'mined' : '—')) + '</span>' +
                '</div>' +
                (j.prompt ? '<div class="text-[15px] mt-1" style="word-break:break-word">' + esc(String(j.prompt).slice(0, 160)) + '</div>' : '') +
              '</div>';
            }).join('') + '</div>';
        }

        if (entries.length) {
          html += '<h3 class="muted text-[15px] mb-2">' + esc(t('exp.recenttx', 'Recent transactions')) + '</h3><div class="xcard p-2">' +
            entries.map(function (e) {
              var pos = (e.delta || 0) > 0;
              return '<div class="kv px-2">' +
                '<dt class="mono">' + esc(e.label || '') + ' · #' + esc(e.height != null ? e.height : '?') + '</dt>' +
                '<dd class="mono" style="color:' + (pos ? '#16a34a' : '#b91c1c') + '">' + (pos ? '+' : '') + esc(dai(e.delta)) + ' DAI</dd>' +
              '</div>';
            }).join('') + '</div>';
        }

        if (!jobs.length && !entries.length) {
          html += '<div class="xcard p-5 text-center muted">' + esc(t('exp.noactivity', 'No activity recorded for this address yet.')) + '</div>';
        }

        el.innerHTML = html;
        bindAddrLinks(el);
        return;
      }

      el.innerHTML = '<div class="tree-note muted">' + esc(t('exp.noresults', 'No results for')) + ' "' + esc(q) + '"</div>';
    }).catch(function (e) { errorBox(el, e.message); });
  }

  // ── boot ───────────────────────────────────────────────────────────────────
  var programs = [];
  var datasets = [];
  var spacePrivate = true;
  var spaceHistory = [];
  var recognition = null;
  var viewAsVisitor = false;

  function pinnedRows() {
    return Array.prototype.map.call(document.querySelectorAll('#exp-pinned .exp-app'), function (card) {
      return {
        pinned: true,
        name: (card.querySelector('h2') || {}).textContent || '',
        desc: (card.querySelector('p') || {}).textContent || '',
        where: (card.querySelector('.exp-host') || {}).textContent || '',
        href: card.getAttribute('href') || '',
        kind: t('exp.kind.pinned', 'Pinned'),
      };
    });
  }

  function isFileProgram(p) {
    return (p.state && p.state.name === 'document') || (p.engine && p.engine.name === 'document');
  }

  function fileRows() {
    var fromPrograms = programs.filter(isFileProgram).map(function (p) {
      return { source: 'p', id: p.id, name: p.title || p.id, desc: p.entry || 'file', where: p.id, kind: 'file' };
    });
    var fromFiles = datasets.map(function (d) {
      return { source: 'd', id: d.id, name: d.title || d.id, desc: d.file || d.description || 'file', where: d.id, kind: 'file' };
    });
    return fromFiles.concat(fromPrograms);
  }

  function programRows() {
    return programs.filter(function (p) { return !isFileProgram(p); }).map(function (p) {
      var engine = (p.engine && p.engine.name) || '';
      return {
        source: 'run',
        id: p.id,
        name: p.title || p.id || '',
        desc: 'runs on this computer',
        where: p.id || '',
        kind: engine || 'program',
      };
    });
  }

  function matches(row, q) {
    if (!q) return true;
    var blob = (row.name + ' ' + row.desc + ' ' + row.where + ' ' + row.kind).toLowerCase();
    return blob.indexOf(q) !== -1;
  }

  function cardHtml(row, label) {
    return '<button type="button" class="exp-app" data-open="' + esc(row.source + '/' + row.id) + '">'
      + '<div class="exp-app-top"><span class="exp-mark" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M4 18 L12 4 L20 18 Z"/></svg></span>'
      + '<span class="exp-host">' + esc(row.where) + '</span></div>'
      + '<h2>' + esc(row.name) + '</h2>'
      + '<p>' + esc(row.desc) + '</p>'
      + '<span class="exp-open">' + esc(label) + '</span></button>';
  }

  function bindOpen(box) {
    Array.prototype.forEach.call(box.querySelectorAll('[data-open]'), function (btn) {
      btn.addEventListener('click', function () {
        var open = btn.getAttribute('data-open');
        if (open.indexOf('join/') === 0) location.hash = open;
        else location.hash = open.indexOf('run/') === 0 ? open : 'file/' + open;
      });
    });
  }

  function renderPrograms() {
    var rawQ = ($('q') && $('q').value || '').trim();
    var q = rawQ.toLowerCase();
    var hit = $('exp-address-hit');
    var foundAddr = validSpaceAddress(rawQ);
    if (hit) {
      if (!foundAddr) hit.innerHTML = '';
      else {
        hit.innerHTML = cardHtml({
          source: 'join',
          id: foundAddr,
          name: t('exp.space.hosted', 'Space'),
          desc: t('exp.space.hosted.desc', 'This address hosts a space.'),
          where: foundAddr,
        }, t('exp.programs.enter', 'Open'));
        bindOpen(hit);
      }
    }
    var box = $('exp-programs');
    var filesBox = $('exp-files');
    var pinned = pinnedRows().filter(function (row) { return matches(row, q); });
    var rows = programRows().filter(function (row) { return matches(row, q); });
    var files = fileRows().filter(function (row) { return matches(row, q); });
    Array.prototype.forEach.call(document.querySelectorAll('#exp-pinned .exp-app'), function (card) {
      var name = ((card.querySelector('h2') || {}).textContent || '').toLowerCase();
      var host = ((card.querySelector('.exp-host') || {}).textContent || '').toLowerCase();
      var desc = ((card.querySelector('p') || {}).textContent || '').toLowerCase();
      card.hidden = !!q && (name + ' ' + host + ' ' + desc).indexOf(q) === -1;
    });
    if (filesBox) {
      filesBox.innerHTML = files.length
        ? files.map(function (row) { return cardHtml(row, t('exp.file.open', 'Open')); }).join('')
        : '<p class="muted" style="margin:0">' + esc(t('exp.files.empty', 'No shared files on this node yet.')) + '</p>';
      bindOpen(filesBox);
    }
    if (!box) return;
    if (!rows.length) {
      box.innerHTML = '<p class="muted" style="margin:0">' + esc(q
        ? t('exp.noresults', 'No results for')
        : t('exp.programs.empty', 'No programs that run on this node yet.')) + '</p>';
    } else {
      box.innerHTML = rows.map(function (row) { return cardHtml(row, t('exp.program.run', 'Runs here')); }).join('');
      bindOpen(box);
    }
    var body = $('exp-table-body');
    if (!body) return;
    var all = pinned.concat(files).concat(rows);
    body.innerHTML = all.map(function (row) {
      var open = row.pinned ? '' : (row.source === 'run' ? 'run/' + row.id : (row.source ? 'file/' + row.source + '/' + row.id : ''));
      return '<tr data-href="' + esc(row.href || '') + '" data-open="' + esc(open) + '">'
        + '<td>' + esc(row.name) + '</td><td>' + esc(row.kind) + '</td><td>' + esc(row.where) + '</td></tr>';
    }).join('');
    Array.prototype.forEach.call(body.querySelectorAll('tr'), function (tr) {
      tr.addEventListener('click', function () {
        var open = tr.getAttribute('data-open');
        var href = tr.getAttribute('data-href');
        if (open) location.hash = open;
        else if (href && href.charAt(0) === '#') location.hash = href.slice(1);
        else if (href) window.open(href, '_blank', 'noopener');
      });
    });
  }

  function loadPrograms() {
    var pending = 2;
    function done() { if (--pending === 0) { renderPrograms(); applyExplorerHash(); } }
    api('/api/programs').then(function (data) {
      programs = (data && data.programs) || [];
    }).catch(function () { programs = []; }).then(done);
    api('/api/datasets').then(function (data) {
      datasets = (data && data.datasets) || [];
    }).catch(function () { datasets = []; }).then(done);
  }

  function hideStages() {
    $('exp-list').hidden = true;
    $('exp-list-tools').hidden = true;
    $('exp-space').hidden = true;
    stopPresence();
    if ($('exp-file')) $('exp-file').hidden = true;
    if ($('exp-run')) $('exp-run').hidden = true;
    if ($('exp-verify')) $('exp-verify').hidden = true;
    if (window.DaiSpace) DaiSpace.stop();
  }

  function showList() {
    hideStages();
    $('exp-list').hidden = false;
    $('exp-list-tools').hidden = false;
  }

  function setProgramView(which) {
    var table = which === 'table';
    $('view-cards').classList.toggle('active', !table);
    $('view-table').classList.toggle('active', table);
    $('exp-table').hidden = !table;
    Array.prototype.forEach.call(document.querySelectorAll('#exp-list .exp-market, #exp-list .exp-block-title'), function (el) {
      el.hidden = table;
    });
  }

  function readAccess() {
    try { return JSON.parse(localStorage.getItem('dai.space.access') || '{}'); }
    catch (e) { return {}; }
  }

  function gate() {
    var saved = {
      move: $('ac-move') ? $('ac-move').checked : true,
      talk: $('ac-talk') ? $('ac-talk').checked : true,
      create: $('ac-create') ? $('ac-create').checked : false,
      take: $('ac-take') ? $('ac-take').checked : true,
    };
    if (!viewAsVisitor) return { move: true, talk: true, create: true, take: true, owner: true };
    return { move: saved.move, talk: saved.talk, create: saved.create, take: saved.take, owner: false };
  }

  function pushGate() {
    if (window.DaiSpace) DaiSpace.setGate(gate());
    var btn = $('exp-as-visitor');
    if (btn) btn.textContent = t(viewAsVisitor ? 'exp.access.owner' : 'exp.access.visitor', viewAsVisitor ? 'View as owner' : 'View as visitor');
    refreshInv();
  }

  function refreshInv() {
    var el = $('exp-inv');
    if (el && window.DaiSpace) el.textContent = DaiSpace.summary();
  }

  var ME_KEY = 'dai.space.me';
  var spaceAddress = '';
  var spaceMine = true;

  function validSpaceAddress(raw) {
    var s = String(raw || '').trim();
    if (/^dai[0-9a-f]{40}$/i.test(s)) return 'dai' + s.slice(3).toLowerCase();
    if (/^0x[0-9a-f]{40}$/i.test(s)) return '0x' + s.slice(2).toLowerCase();
    return '';
  }

  function myAddress() {
    try { return validSpaceAddress(localStorage.getItem(ME_KEY)); }
    catch (e) { return ''; }
  }

  function spaceUrl(addr) {
    return 'https://iamai.kg/explorer/#join/' + addr;
  }

  var IDENTITY_RE = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|(bc1|[13])[a-zA-HJ-NP-Z0-9]{25,87}|T[1-9A-HJ-NP-Za-km-z]{33}|(EQ|UQ|kQ|0Q)[a-zA-Z0-9_-]{46}|G[A-Z2-7]{55})$/;
  var DOMAIN_RE = /^[a-z0-9_-]+(\.[a-z0-9_-]+)+$/i;

  function identityInput(raw) {
    var s = String(raw || '').trim();
    if (!s || s.length > 253) return '';
    if (IDENTITY_RE.test(s) || DOMAIN_RE.test(s)) return s;
    return '';
  }

  function searchSpaces(q) {
    var daiAddr = validSpaceAddress(q);
    if (daiAddr && daiAddr.indexOf('dai') === 0 && window.DaiConstellation) {
      DaiConstellation.select(daiAddr);
      return;
    }
    var id = identityInput(q);
    var label = $('exp-sky-addr');
    if (!id) {
      if (label) label.textContent = q;
      return;
    }
    api('/api/space/verified?wallet=' + encodeURIComponent(id)).then(function (d) {
      var spaces = (d && d.spaces) || [];
      if (spaces[0] && window.DaiConstellation) DaiConstellation.select(spaces[0].space);
      else if (label) label.textContent = id;
    }).catch(function () {
      if (label) label.textContent = id;
    });
  }

  function runQuery() {
    var q = ($('q').value || '').trim();
    if (!q) return;
    if (modeName === 'apps') { renderPrograms(); return; }
    if (modeName === 'space') { searchSpaces(q); return; }
    search();
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).catch(function () { return copyFallback(text); });
    }
    copyFallback(text);
    return Promise.resolve();
  }

  function copyFallback(text) {
    var el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.left = '-9999px';
    document.body.appendChild(el);
    el.select();
    try { document.execCommand('copy'); } catch (e) {}
    el.remove();
    return Promise.resolve();
  }

  function paintSpace() {
    var title = $('exp-space-title');
    if (title) {
      title.textContent = spaceMine
        ? t('exp.space.title', 'Your space')
        : t('exp.space.connected', 'This space is') + ' ' + shortHash(spaceAddress, 8);
    }
    var note = $('exp-space-note');
    if (note) {
      note.textContent = spaceMine
        ? t('exp.space.note', 'Arrow keys move. Drag to look. You are the owner. A visitor is another DAI address. Files open as pages. Programs that run stay on this computer.')
        : t('exp.space.visitor', 'You are a visitor here. Home takes you back to your space.');
    }
    var access = $('exp-access');
    if (access) access.hidden = !spaceMine;
    var share = $('exp-share');
    if (share && share.textContent !== t('exp.space.copied', 'Copied')) {
      share.disabled = !spaceAddress;
    }
    var home = $('exp-space-home');
    if (home) home.hidden = !!spaceMine;
    var verifyBtn = $('exp-get-verified');
    if (verifyBtn) verifyBtn.hidden = !spaceMine;
    var logBtn = $('exp-log');
    if (logBtn) logBtn.hidden = !spaceMine;
    paintOwner(null);
  }

  function shortDai(address) {
    if (window.DaiConstellation && DaiConstellation.shortAddress) return DaiConstellation.shortAddress(address);
    var m = /^dai([0-9a-f]{40})$/i.exec(String(address || '').trim());
    if (!m) return String(address || '');
    return 'dai' + m[1].slice(0, 3) + '...' + m[1].slice(-4);
  }

  function paintOwner(record) {
    var log = $('exp-space-log');
    if (!log || !spaceAddress) return;
    var alias = record && record.verified && record.alias;
    log.setAttribute('data-who', alias ? ('\u2713 ' + alias) : shortDai(spaceAddress));
    if (alias && window.DaiConstellation && DaiConstellation.rememberAlias) {
      DaiConstellation.rememberAlias(spaceAddress, alias);
    }
  }

  var balanceTicket = '';
  var downloadShown = false;

  function downloadHref() {
    var ua = navigator.userAgent || '';
    var platform = navigator.platform || '';
    if (/Android/i.test(ua)) return { href: 'https://iamai.kg/binaries/dai-miner-wallet.apk?v=0.5.1.18', name: 'dai-miner-wallet.apk' };
    if (/iPhone|iPad|iPod/i.test(ua)) return { href: 'https://iamai.kg/wallet/', name: 'DAI Wallet' };
    if (/Win/i.test(platform) || /Windows/i.test(ua)) return { href: 'https://github.com/iamaihub/dai-miner/releases/latest/download/dai-miner-windows-x64.exe', name: 'dai-miner-windows-x64.exe' };
    if (/Mac/i.test(platform)) {
      var arm = /arm|aarch64/i.test(ua);
      return arm
        ? { href: 'https://github.com/iamaihub/dai-miner/releases/latest/download/dai-miner-macos-amd.dmg', name: 'dai-miner-macos-amd.dmg' }
        : { href: 'https://github.com/iamaihub/dai-miner/releases/latest/download/dai-miner-macos-intel.dmg', name: 'dai-miner-macos-intel.dmg' };
    }
    var armL = /aarch64|arm64/i.test(ua + ' ' + platform);
    return armL
      ? { href: 'https://github.com/iamaihub/dai-miner/releases/latest/download/dai-miner-linux-arm64.AppImage', name: 'dai-miner-linux-arm64.AppImage' }
      : { href: 'https://github.com/iamaihub/dai-miner/releases/latest/download/dai-miner-linux-x64.AppImage', name: 'dai-miner-linux-x64.AppImage' };
  }

  function showDownload() {
    var modal = $('exp-download-modal');
    var link = $('exp-download-link');
    if (!modal || !link) return;
    var pick = downloadHref();
    link.href = pick.href;
    link.textContent = t('exp.download.get', 'Download') + ' · ' + pick.name;
    modal.hidden = false;
    downloadShown = true;
  }

  function loadBalance(address) {
    var el = $('exp-balance');
    var who = validSpaceAddress(address);
    if (!el) return;
    if (!who) {
      el.hidden = true;
      el.textContent = '';
      spaceAssets = {};
      var embedded = document.documentElement.classList.contains('exp-embedded');
      if (!embedded && !downloadShown) showDownload();
      return;
    }
    var gone = $('exp-download-modal');
    if (gone) gone.hidden = true;
    el.hidden = false;
    el.textContent = '— DAI';
    balanceTicket = who;
    api('/api/wallet/balance?address=' + encodeURIComponent(who)).then(function (b) {
      if (balanceTicket !== who) return;
      var got = validSpaceAddress(b && b.address);
      if (got && got !== who) return;
      var held = dai(b.balance) + ' DAI';
      var assets = b.assets || {};
      Object.keys(assets).forEach(function (ticker) {
        var row = assets[ticker];
        if (row && row.display) held += ' · ' + row.display + ' ' + ticker;
      });
      spaceAssets = assets;
      el.textContent = held;
    }).catch(function () {});
  }

  var spaceAssets = {};
  var presenceTimer = 0;
  var presenceId = '';

  function clientId() {
    if (presenceId) return presenceId;
    try { presenceId = sessionStorage.getItem('dai.space.client') || ''; } catch (e) { presenceId = ''; }
    if (!presenceId) {
      presenceId = 'p' + Math.random().toString(16).slice(2) + Date.now().toString(16);
      try { sessionStorage.setItem('dai.space.client', presenceId); } catch (e) {}
    }
    return presenceId;
  }

  function stopPresence() {
    if (presenceTimer) clearInterval(presenceTimer);
    presenceTimer = 0;
  }

  function startPresence() {
    stopPresence();
    if (!spaceAddress) return;
    function tick() {
      if (!window.DaiSpace || !DaiSpace.place) return;
      var at = DaiSpace.place();
      if (!at) return;
      fetch(API + '/api/space/presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          space: spaceAddress,
          id: clientId(),
          x: at.x,
          z: at.z,
          yaw: at.yaw,
          pitch: at.pitch,
          name: myAddress() || clientId(),
        }),
      }).then(function (r) { return r.json(); }).then(function (data) {
        if (window.DaiSpace && DaiSpace.setOthers) DaiSpace.setOthers((data && data.others) || []);
      }).catch(function () {});
    }
    tick();
    presenceTimer = setInterval(tick, 1000);
  }

  function showComputeCode() {
    var box = $('exp-compute');
    var img = $('exp-compute-qr');
    if (!box || !spaceAddress) return;
    box.hidden = false;
    var code = 'dai-cluster:' + spaceAddress;
    if (img) {
      api('/api/explorer/qr?text=' + encodeURIComponent(code)).then(function (d) {
        if (d && d.dataUrl) img.src = d.dataUrl;
      }).catch(function () {});
    }
  }

  function openChest(which) {
    var modal = $('exp-chest-modal');
    var title = $('exp-chest-title');
    var list = $('exp-chest-list');
    if (!modal || !list) return;
    if (title) title.textContent = which === 'private'
      ? t('exp.chest.private', 'Private chest')
      : t('exp.chest.public', 'Public pack');
    list.textContent = t('exp.loading', 'Loading…');
    modal.hidden = false;
    api('/api/datasets').then(function (data) {
      var rows = ((data && data.datasets) || []).filter(function (d) {
        if (which === 'private') return d.sensitivity === 'local';
        return d.sensitivity && d.sensitivity !== 'local';
      });
      if (!rows.length) {
        list.textContent = t('exp.chest.empty', 'Nothing in here yet.');
        return;
      }
      list.innerHTML = rows.map(function (d) {
        return '<button type="button" class="exp-app" data-open="d/' + esc(d.id) + '"><h2>' + esc(d.title || d.id) + '</h2><p>' + esc(d.file || d.sensitivity || '') + '</p></button>';
      }).join('');
      bindOpen(list);
    }).catch(function () {
      list.textContent = t('exp.chest.empty', 'Nothing in here yet.');
    });
  }

  function shopState() {
    if (window.DaiSpace && DaiSpace.shop) return DaiSpace.shop();
    return { accept: ['DAI'], items: [] };
  }

  function renderShop() {
    var hold = $('exp-shop-hold');
    var list = $('exp-shop-items');
    var form = $('exp-shop-form');
    var accept = $('exp-shop-accept');
    var shop = shopState();
    if (form) form.hidden = !spaceMine;
    if (accept) {
      accept.hidden = !spaceMine;
      if (!accept.value) accept.value = (shop.accept || []).filter(function (item) { return item !== 'DAI'; }).join(', ');
    }
    if (hold) {
      var keys = Object.keys(spaceAssets || {});
      hold.textContent = keys.length
        ? keys.map(function (ticker) {
            var row = spaceAssets[ticker];
            return (row && row.display ? row.display : '0') + ' ' + ticker;
          }).join(' · ')
        : t('exp.shop.empty', 'This wallet is not holding a stablecoin yet.');
    }
    if (!list) return;
    var items = shop.items || [];
    list.innerHTML = items.length ? items.map(function (item) {
      var unlocked = window.DaiSpace && DaiSpace.unlocked && DaiSpace.unlocked(item.id);
      return '<div class="exp-shop-row"><div><strong>' + esc(item.name) + '</strong><p>'
        + esc(item.price) + ' ' + esc(item.currency || 'DAI')
        + (item.prompt ? ' · ' + esc(item.prompt) : '')
        + (item.mechanic === 'fly' ? ' · ' + esc(String(item.minutes || 0)) + ' min' : '')
        + '</p></div>' + (unlocked
          ? '<button type="button" class="exp-view" disabled>Unlocked</button>'
          : '<button type="button" class="exp-home-btn" data-buy="' + esc(item.id) + '">Buy</button>')
        + '</div>';
    }).join('') : '<p>' + esc(t('exp.shop.none', 'Nothing is for sale yet.')) + '</p>';
  }

  function saveShop(shop) {
    if (window.DaiSpace && DaiSpace.setShop) DaiSpace.setShop(shop);
    fillPayCurrencies(shop.accept);
    return fetch(API + '/api/space/scene', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ space: spaceAddress, shop: shop }),
    }).catch(function () {});
  }

  function openShop() {
    var modal = $('exp-shop-modal');
    if (!modal) return;
    modal.hidden = false;
    renderShop();
  }

  function buyShopItem(id) {
    var shop = shopState();
    var item = (shop.items || []).filter(function (row) { return row.id === id; })[0];
    if (!item) return;
    var payer = myAddress() || nodeWallet;
    fetch(API + '/api/wallet/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        from: payer,
        to: spaceAddress,
        amount: item.price,
        currency: item.currency || 'DAI',
        memo: ('shop ' + item.name).slice(0, 120),
        idempotencyKey: 'shop:' + payer + ':' + item.id + ':' + Date.now(),
      }),
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok || !data.txHash) throw new Error((data && data.error) || 'payment failed');
        return fetch(API + '/api/space/shop', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ space: spaceAddress, item: item.id, payer: payer, txHash: data.txHash }),
        }).then(function (res) {
          return res.json().then(function (body) {
            if (!res.ok) throw new Error((body && body.error) || 'shop failed');
            if (window.DaiSpace && body.scene) DaiSpace.importState(body.scene, spaceAddress);
            if (window.DaiSpace && DaiSpace.unlock) DaiSpace.unlock(item.id, item.minutes);
            appendSpaceLog((item.name || 'Item') + ' unlocked. ' + data.txHash);
            renderShop();
          });
        });
      });
    }).catch(function (e) { appendSpaceLog(e.message || 'payment failed'); });
  }

  function publishBar() {
    var addr = spaceAddress || myAddress() || '';
    try { parent.postMessage({ type: 'dai-bar', address: addr }, '*'); } catch (e) {}
  }

  var nodeWallet = '';
  var spaceHosted = false;
  var worldTicket = 0;
  var lastPayment = null;

  function applyAccess(access) {
    if (!access) return;
    if ($('ac-move')) $('ac-move').checked = access.move !== false;
    if ($('ac-talk')) $('ac-talk').checked = access.talk !== false;
    if ($('ac-create')) $('ac-create').checked = access.create === true;
    if ($('ac-take')) $('ac-take').checked = access.take !== false;
    if (window.DaiSpace) DaiSpace.setAccess({
      move: access.move !== false,
      talk: access.talk !== false,
      create: access.create === true,
      take: access.take !== false,
    });
  }

  function fillPayCurrencies(accept) {
    var sel = $('exp-pay');
    if (!sel) return;
    var cur = sel.value || 'DAI';
    var list = ['DAI'].concat((accept || []).filter(function (item) { return item && item !== 'DAI'; }));
    sel.innerHTML = list.map(function (item) { return '<option value="' + esc(item) + '">' + esc(item) + '</option>'; }).join('');
    if (list.indexOf(cur) >= 0) sel.value = cur;
  }

  function showUnhosted() {
    spaceHosted = false;
    var note = $('exp-unhosted');
    if (note) {
      note.hidden = false;
      note.textContent = t('exp.space.unhosted', 'This address has no space. A space runs only on the node that holds the wallet. This computer is a client for every other address.');
    }
    var world = $('exp-world');
    if (world) world.hidden = true;
    var unity = $('exp-unity');
    if (unity) { unity.hidden = true; unity.removeAttribute('src'); }
    var ui = document.querySelector('#exp-space .exp-space-ui');
    if (ui) ui.hidden = true;
    var box = $('exp-compute');
    if (box) box.hidden = true;
    if (window.DaiSpace) DaiSpace.stop();
  }

  function showHosted(scene) {
    spaceHosted = true;
    var note = $('exp-unhosted');
    if (note) note.hidden = true;
    var ui = document.querySelector('#exp-space .exp-space-ui');
    if (ui) ui.hidden = false;
    var world = $('exp-world');
    if (world) world.hidden = false;
    if (window.DaiSpace) {
      DaiSpace.mount($('exp-world'));
      DaiSpace.importState((scene && (scene.sprites || scene.wall)) ? scene : {}, spaceAddress);
      if (scene && scene.access) applyAccess(scene.access);
      if (scene && scene.shop) fillPayCurrencies(scene.shop.accept);
      DaiSpace.setAction(act);
      DaiSpace.start();
      pushGate();
    }
    showComputeCode();
    mountUnity();
  }

  function openWorld(address) {
    var ticket = ++worldTicket;
    var requested = validSpaceAddress(address);
    var me = myAddress();
    spaceAddress = requested || me || '';
    spaceMine = !requested || (!!me && requested === me);
    hideStages();
    $('exp-space').hidden = false;
    viewAsVisitor = !spaceMine;
    paintSpace();
    spaceHosted = false;
    if ($('ac-move')) $('ac-move').checked = true;
    if ($('ac-talk')) $('ac-talk').checked = true;
    if ($('ac-create')) $('ac-create').checked = false;
    if ($('ac-take')) $('ac-take').checked = true;
    if (window.DaiSpace) DaiSpace.keep(spaceAddress);
    var world = $('exp-world');
    if (world) world.hidden = true;
    var unityFrame = $('exp-unity');
    if (unityFrame) { unityFrame.hidden = true; unityFrame.removeAttribute('src'); }
    var unhosted = $('exp-unhosted');
    if (unhosted) unhosted.hidden = true;
    loadBalance(myAddress());
    startPresence();
    publishBar();
    maybeLease();
    refreshVerified();
    api('/api/space/host?space=' + encodeURIComponent(spaceAddress)).then(function (host) {
      if (ticket !== worldTicket) return null;
      nodeWallet = (host && host.wallet) || '';
      if (!host || !host.hosted) { showUnhosted(); return null; }
      return api('/api/space/scene?space=' + encodeURIComponent(spaceAddress));
    }).then(function (data) {
      if (!data || ticket !== worldTicket) return;
      showHosted(data.scene || data);
    }).catch(function () {
      if (ticket !== worldTicket) return;
      showUnhosted();
    });
  }

  function rememberMe(raw) {
    var next = validSpaceAddress(raw);
    if (!next) return;
    try { localStorage.setItem(ME_KEY, next); } catch (e) {}
    loadBalance(next);
    var hash = (location.hash || '').replace(/^#/, '');
    var open = $('exp-space') && !$('exp-space').hidden;
    if (hash === 'home' && open && spaceAddress !== next) openWorld(next);
    else if (open) paintSpace();
  }

  function shareSpace() {
    if (!spaceAddress) return;
    var modal = $('exp-share-modal');
    var addr = $('exp-share-addr');
    var img = $('exp-share-qr');
    var link = spaceUrl(spaceAddress);
    if (addr) addr.textContent = link;
    if (img) img.removeAttribute('src');
    if (modal) modal.hidden = false;
    api('/api/explorer/qr?text=' + encodeURIComponent(link)).then(function (d) {
      if (img && d && d.dataUrl) img.src = d.dataUrl;
    }).catch(function () {});
    publishBar();
  }

  function copyShareAddress() {
    if (!spaceAddress) return;
    var btn = $('exp-share-copy');
    copyText(spaceUrl(spaceAddress)).then(function () {
      if (!btn) return;
      btn.textContent = t('exp.space.copied', 'Copied');
      setTimeout(function () {
        if ($('exp-share-copy')) $('exp-share-copy').textContent = t('exp.share.copy', 'Copy link');
      }, 1600);
    });
  }

  function maybeLease() {
    if (!spaceAddress) return;
    if (document.documentElement.classList.contains('exp-embedded')) return;
    var mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    if (!mobile) return;
    try { if (sessionStorage.getItem('dai.leased') === spaceAddress) return; } catch (e) {}
    try { sessionStorage.setItem('dai.leased', spaceAddress); } catch (e) {}
    var deep = /Android/i.test(navigator.userAgent || '')
      ? 'intent://join/' + spaceAddress + '#Intent;scheme=dai;package=com.dai.wallet;end'
      : 'dai://join/' + spaceAddress;
    var frame = document.createElement('iframe');
    frame.style.display = 'none';
    frame.src = deep;
    document.body.appendChild(frame);
    setTimeout(function () { frame.remove(); }, 1500);
  }

  function mountUnity() {
    var frame = $('exp-unity');
    var world = $('exp-world');
    if (!frame || !spaceHosted) return;
    var ticket = worldTicket;
    var address = spaceAddress;
    api('/api/space/unity?space=' + encodeURIComponent(address)).then(function (d) {
      if (ticket !== worldTicket || !spaceHosted || !d || !d.url) return;
      frame.hidden = false;
      if (frame.getAttribute('src') !== d.url) frame.src = d.url;
      if (world) world.hidden = true;
    }).catch(function () {});
  }

  function refreshVerified() {
    var mark = $('exp-check');
    if (!mark) return;
    mark.hidden = true;
    if (!spaceAddress) return;
    api('/api/space/verified?space=' + encodeURIComponent(spaceAddress)).then(function (d) {
      paintOwner(d && d.record);
      if (!d || !d.verified || !d.record) return;
      mark.hidden = false;
      mark.dataset.record = JSON.stringify(d.record);
    }).catch(function () {});
  }

  function showProfiles() {
    var mark = $('exp-check');
    var modal = $('exp-profiles-modal');
    var box = $('exp-profiles');
    if (!mark || !modal || !box) return;
    var record = {};
    try { record = JSON.parse(mark.dataset.record || '{}'); } catch (e) { record = {}; }
    var profile = record.profile || {};
    var links = (profile.links || []).map(function (link) {
      var href = link.url || link.profileUrl || '';
      var name = (link.platform || '') + (link.identity ? ' · ' + link.identity : '');
      return href
        ? '<a href="' + esc(href) + '" target="_blank" rel="noopener">' + esc(name || href) + '</a>'
        : '<div>' + esc(name) + '</div>';
    }).join('');
    box.innerHTML = '<div class="mono">' + esc(record.address || '') + '</div>'
      + '<div>' + esc(record.verdict || '') + (record.confidence ? ' · ' + esc(String(record.confidence)) : '') + '</div>'
      + (profile.displayName ? '<div>' + esc(profile.displayName) + '</div>' : '')
      + (profile.bio ? '<p>' + esc(profile.bio) + '</p>' : '')
      + (record.reasoning ? '<p>' + esc(record.reasoning) + '</p>' : '')
      + links;
    modal.hidden = false;
  }

  function openSayLog() {
    var modal = $('exp-log-modal');
    var body = $('exp-log-body');
    if (!modal || !body || !spaceAddress) return;
    modal.hidden = false;
    body.textContent = t('exp.loading', 'Loading…');
    api('/api/space/say?space=' + encodeURIComponent(spaceAddress)).then(function (d) {
      var rows = (d && d.messages) || [];
      body.textContent = rows.length
        ? rows.map(function (row) {
            var who = (row.role === 'space' || row.from === 'space') ? 'space' : (row.from || row.role || '');
            return who + ': ' + row.text;
          }).join('\n\n')
        : t('exp.log.empty', 'No messages yet.');
    }).catch(function (e) {
      body.textContent = e.message || 'log unavailable';
    });
  }

  function recordSay(text, role) {
    if (!spaceAddress || !text) return;
    fetch(API + '/api/space/say', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        space: spaceAddress,
        from: role === 'space' ? 'space' : (myAddress() || clientId()),
        text: String(text).slice(0, 500),
        role: role || 'player',
        private: spacePrivate,
      }),
    }).catch(function () {});
  }

  var WC_PROJECT = '19b665fdf05c123dbde90a97b27eafc2';

  function loadWalletConnect() {
    if (window.DaiWalletConnect && window.DaiWalletConnect.SignClient && window.DaiWalletConnect.WalletConnectModal) {
      return Promise.resolve(window.DaiWalletConnect);
    }
    return new Promise(function (resolve, reject) {
      var src = 'vendor/wc.js';
      var scripts = document.getElementsByTagName('script');
      for (var i = 0; i < scripts.length; i++) {
        var current = scripts[i].getAttribute('src') || '';
        if (current.indexOf('explorer.js') >= 0) {
          src = current.replace(/explorer\.js(\?.*)?$/, 'vendor/wc.js');
          break;
        }
      }
      var s = document.createElement('script');
      s.src = src;
      s.async = true;
      s.onload = function () {
        if (window.DaiWalletConnect && window.DaiWalletConnect.SignClient) resolve(window.DaiWalletConnect);
        else reject(new Error('WalletConnect loaded without SignClient'));
      };
      s.onerror = function () { reject(new Error('WalletConnect script failed to load')); };
      document.head.appendChild(s);
    });
  }

  function hexMessage(text) {
    var bytes = new TextEncoder().encode(text);
    var hex = '0x';
    for (var i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
    return hex;
  }

  function wcAccount(session, chain) {
    var ns = session && session.namespaces && session.namespaces[chain === 'solana' ? 'solana' : 'eip155'];
    var full = ns && ns.accounts && ns.accounts[0];
    if (!full) return null;
    var parts = String(full).split(':');
    return { chainId: parts.slice(0, 2).join(':'), address: parts.slice(2).join(':') };
  }

  function openWallet(chain) {
    var status = $('exp-verify-status');
    if (!spaceAddress) {
      if (status) status.textContent = t('exp.verify.needspace', 'This page does not know the space address yet.');
      return;
    }
    if (status) status.textContent = t('exp.verify.opening', 'Opening the wallet…');
    var namespaces = chain === 'solana'
      ? { solana: { methods: ['solana_signMessage'], chains: ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'], events: [] } }
      : { eip155: { methods: ['personal_sign'], chains: ['eip155:1'], events: ['accountsChanged'] } };
    loadWalletConnect().then(function (mod) {
      var SignClient = mod.SignClient;
      var Modal = mod.WalletConnectModal;
      return SignClient.init({
          projectId: WC_PROJECT,
          metadata: {
            name: 'DAI Explorer',
            description: 'Verify a DAI space',
            url: 'https://iamai.kg',
            icons: ['https://iamai.kg/favicon-32.png'],
          },
        }).then(function (client) {
          var modal = new Modal({ projectId: WC_PROJECT });
          return client.connect({ requiredNamespaces: namespaces }).then(function (started) {
            if (started.uri) modal.openModal({ uri: started.uri });
            return started.approval().then(function (session) {
              try { modal.closeModal(); } catch (e) {}
              var account = wcAccount(session, chain);
              if (!account) throw new Error('wallet did not share an account');
              return api('/api/space/verify-nonce?space=' + encodeURIComponent(spaceAddress)).then(function (nonce) {
                var message = nonce.message;
                var request = chain === 'solana'
                  ? { method: 'solana_signMessage', params: { pubkey: account.address, message: message } }
                  : { method: 'personal_sign', params: [hexMessage(message), account.address] };
                return client.request({
                  topic: session.topic,
                  chainId: account.chainId,
                  request: request,
                }).then(function (signature) {
                  var sig = signature && signature.signature ? signature.signature : signature;
                  return fetch(API + '/api/space/verify', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify({
                      space: spaceAddress,
                      chain: chain,
                      address: account.address,
                      message: message,
                      signature: sig,
                    }),
                  }).then(function (r) { return r.json(); });
                });
              });
            });
          });
        });
    }).then(function (result) {
      if (!result) return;
      if (status) status.textContent = (result.record && result.record.verdict) || (result.error || '');
      refreshVerified();
      if (result.verified) location.hash = 'home';
    }).catch(function (e) {
      if (status) status.textContent = e.message || String(e);
    });
  }

  function sniffName(name, bytes) {
    var parts = String(name || '').toLowerCase().split('.');
    var ext = parts.length > 1 ? parts.pop() : '';
    var head = '';
    try { head = new TextDecoder().decode(bytes.subarray ? bytes.subarray(0, 16) : bytes.slice(0, 16)).trim().toLowerCase(); }
    catch (e) { head = ''; }
    if (ext === 'html' || ext === 'htm' || head.charAt(0) === '<') return 'html';
    if (ext === 'md' || ext === 'markdown') return 'md';
    if (ext === 'pdf' || head.indexOf('%pdf') === 0) return 'pdf';
    if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].indexOf(ext) >= 0) return 'image';
    if (['mp3', 'ogg', 'wav'].indexOf(ext) >= 0) return 'audio';
    if (['glb', 'fbx'].indexOf(ext) >= 0) return 'model';
    return 'text';
  }

  function modelDetail(name, bytes) {
    var lines = [name + ' · ' + bytes.length + ' bytes'];
    if (bytes.length > 20 && bytes[0] === 0x67 && bytes[1] === 0x6c && bytes[2] === 0x54 && bytes[3] === 0x46) {
      try {
        var view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        var chunkLen = view.getUint32(12, true);
        var doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + chunkLen)));
        lines.push('meshes ' + ((doc.meshes && doc.meshes.length) || 0));
        lines.push('materials ' + ((doc.materials && doc.materials.length) || 0));
        if (doc.asset && doc.asset.extras) lines.push(JSON.stringify(doc.asset.extras));
        if (doc.extras) lines.push(JSON.stringify(doc.extras));
      } catch (e) { lines.push('glTF'); }
    } else if (bytes.length > 20) {
      var head = '';
      try { head = new TextDecoder().decode(bytes.subarray(0, 18)); } catch (e) { head = ''; }
      if (head.indexOf('Kaydara') === 0) lines.push('FBX');
      else lines.push('model');
    }
    return lines.join('\n');
  }

  function mdInline(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  }

  function mdCells(line) {
    return line.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|');
  }

  function mdSep(line) {
    return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  }

  function renderMarkdown(raw) {
    var text = esc(String(raw || '')).replace(/\r\n/g, '\n');
    var fences = [];
    text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, function (_, code) {
      fences.push('<pre><code>' + code.replace(/^\n|\n$/g, '') + '</code></pre>');
      return '\u0000F' + (fences.length - 1) + '\u0000';
    });
    var lines = text.split('\n');
    var out = [];
    var list = null;
    function closeList() {
      if (!list) return;
      out.push(list === 'ul' ? '</ul>' : '</ol>');
      list = null;
    }
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var fence = /^\u0000F(\d+)\u0000$/.exec(line.trim());
      if (fence) { closeList(); out.push(fences[Number(fence[1])]); continue; }
      if (/^\s*---\s*$/.test(line)) { closeList(); out.push('<hr>'); continue; }
      if (/^\s*\|/.test(line) && i + 1 < lines.length && mdSep(lines[i + 1])) {
        closeList();
        var heads = mdCells(line);
        var rows = [];
        i += 2;
        while (i < lines.length && /^\s*\|/.test(lines[i])) { rows.push(mdCells(lines[i])); i++; }
        i--;
        out.push('<table><thead><tr>' + heads.map(function (c) { return '<th>' + mdInline(c.trim()) + '</th>'; }).join('') + '</tr></thead><tbody>' +
          rows.map(function (r) { return '<tr>' + r.map(function (c) { return '<td>' + mdInline(c.trim()) + '</td>'; }).join('') + '</tr>'; }).join('') +
          '</tbody></table>');
        continue;
      }
      var heading = /^(#{1,3}) (.*)$/.exec(line);
      if (heading) {
        closeList();
        var level = heading[1].length;
        out.push('<h' + level + '>' + mdInline(heading[2]) + '</h' + level + '>');
        continue;
      }
      var bullet = /^[-*] (.*)$/.exec(line);
      if (bullet) {
        if (list !== 'ul') { closeList(); list = 'ul'; out.push('<ul>'); }
        out.push('<li>' + mdInline(bullet[1]) + '</li>');
        continue;
      }
      var numbered = /^\d+\. (.*)$/.exec(line);
      if (numbered) {
        if (list !== 'ol') { closeList(); list = 'ol'; out.push('<ol>'); }
        out.push('<li>' + mdInline(numbered[1]) + '</li>');
        continue;
      }
      if (!line.trim()) { closeList(); continue; }
      closeList();
      out.push('<p>' + mdInline(line) + '</p>');
    }
    closeList();
    return out.join('');
  }

  function showBytes(name, buf, extra) {
    var body = $('exp-file-body');
    var bytes = new Uint8Array(buf);
    var kind = sniffName(name, bytes);
    body.innerHTML = '';
    if (kind === 'html') {
      var frame = document.createElement('iframe');
      frame.setAttribute('sandbox', '');
      frame.srcdoc = new TextDecoder().decode(bytes);
      body.appendChild(frame);
      return;
    }
    if (kind === 'md') {
      var md = document.createElement('div');
      md.className = 'exp-md';
      md.innerHTML = renderMarkdown(new TextDecoder().decode(bytes));
      body.appendChild(md);
      return;
    }
    if (kind === 'audio') {
      var audioUrl = URL.createObjectURL(new Blob([bytes]));
      var audio = document.createElement('audio');
      audio.controls = true;
      audio.src = audioUrl;
      body.appendChild(audio);
      var useSound = document.createElement('button');
      useSound.type = 'button';
      useSound.className = 'exp-home-btn';
      useSound.textContent = t('exp.model.add', 'Add to this space');
      useSound.addEventListener('click', function () {
        placeCard(Object.assign({ kind: 'sound', file: name, title: (extra && extra.title) || name, url: audioUrl }, extra || {}));
      });
      body.appendChild(useSound);
      return;
    }
    if (kind === 'model') {
      var note = document.createElement('p');
      note.style.whiteSpace = 'pre-wrap';
      var detail = modelDetail(name, bytes);
      var params = extra && extra.parameters;
      if (params && Object.keys(params).length) detail += '\n' + JSON.stringify(params);
      note.textContent = detail;
      body.appendChild(note);
      var add = document.createElement('button');
      add.type = 'button';
      add.className = 'exp-home-btn';
      add.textContent = t('exp.model.add', 'Add to this space');
      add.addEventListener('click', function () {
        var card = Object.assign({ kind: 'model', file: name, title: (extra && extra.title) || name }, extra || {});
        placeCard(card);
      });
      body.appendChild(add);
      return;
    }
    if (kind === 'pdf' || kind === 'image') {
      var url = URL.createObjectURL(new Blob([bytes], { type: kind === 'pdf' ? 'application/pdf' : '' }));
      if (kind === 'pdf') {
        var pdf = document.createElement('iframe');
        pdf.src = url;
        body.appendChild(pdf);
      } else {
        var img = document.createElement('img');
        img.alt = name;
        img.src = url;
        body.appendChild(img);
        var tex = document.createElement('button');
        tex.type = 'button';
        tex.className = 'exp-home-btn';
        tex.textContent = t('exp.texture', 'Use as texture');
        tex.addEventListener('click', function () {
          var image = new Image();
          image.onload = function () {
            if (window.DaiSpace && DaiSpace.setFloor) DaiSpace.setFloor(image);
          };
          image.src = url;
        });
        body.appendChild(tex);
      }
      return;
    }
    var pre = document.createElement('pre');
    pre.textContent = new TextDecoder().decode(bytes);
    body.appendChild(pre);
  }

  function openFile(source, id) {
    hideStages();
    $('exp-file').hidden = false;
    var program = programs.find(function (p) { return p.id === id; });
    var dataset = datasets.find(function (d) { return d.id === id; });
    var title = (source === 'd' ? (dataset && (dataset.title || dataset.id)) : (program && (program.title || program.id))) || id;
    $('exp-file-title').textContent = title;
    $('exp-file-note').textContent = 'Opening…';
    $('exp-file-body').innerHTML = '';
    var url = source === 'd'
      ? '/api/datasets/' + encodeURIComponent(id) + '/file'
      : '/api/programs/' + encodeURIComponent(id) + '/artifact';
    var name = source === 'd' ? (dataset && dataset.file) : ((program && program.entry) || id);
    fetch(API + url).then(function (r) {
      var dispo = r.headers.get('Content-Disposition') || '';
      var match = /filename="([^"]+)"/.exec(dispo);
      if (match) name = match[1];
      if (!r.ok) throw new Error('missing');
      return r.arrayBuffer();
    }).then(function (buf) {
      $('exp-file-note').textContent = name || title;
      showBytes(name || title, buf, {
        id: source === 'd' ? id : '',
        title: title,
        parameters: (dataset && dataset.parameters) || {},
        description: (dataset && dataset.description) || '',
      });
    }).catch(function () {
      $('exp-file-note').textContent = title + '. ' + t('exp.file.missing', 'This is a file, not a space. The bytes are not on this node yet.');
    });
  }

  function openRun(id) {
    hideStages();
    $('exp-run').hidden = false;
    var program = programs.find(function (p) { return p.id === id; });
    $('exp-run-title').textContent = (program && (program.title || program.id)) || id;
    $('exp-run-note').textContent = t('exp.program.note', 'This program runs on the owner\'s computer. Chat on this node can use what it exposes, the way a local Ethereum RPC would. It is not a page and it is not the space.');
  }

  function openSpace() { openWorld(); }

  function closeSpace() {
    var frame = $('exp-space');
    if (frame) frame.classList.remove('exp-space-fill');
    var active = document.fullscreenElement || document.webkitFullscreenElement;
    if (active && active.id === 'exp-space') {
      var exit = document.exitFullscreen || document.webkitExitFullscreen;
      if (exit) { try { exit.call(document); } catch (e) {} }
    }
    showList();
  }

  function applyExplorerHash() {
    var h = (location.hash || '').replace(/^#/, '');
    if (h === 'verify') {
      showMode('apps');
      hideStages();
      if ($('exp-verify')) $('exp-verify').hidden = false;
      return true;
    }
    if (h === 'home') { showMode('apps'); openWorld(myAddress()); return true; }
    if (h.indexOf('join/') === 0) {
      showMode('apps');
      var joined = validSpaceAddress(decodeURIComponent(h.slice(5)));
      if (joined) openWorld(joined);
      else showList();
      return true;
    }
    if (h.indexOf('file/') === 0) {
      var rest = h.slice(5);
      var slash = rest.indexOf('/');
      if (slash > 0) {
        showMode('apps');
        openFile(rest.slice(0, slash), decodeURIComponent(rest.slice(slash + 1)));
        return true;
      }
    }
    if (h.indexOf('run/') === 0) {
      showMode('apps');
      openRun(decodeURIComponent(h.slice(4)));
      return true;
    }
    if (h.indexOf('space/') === 0) {
      var id = decodeURIComponent(h.slice(6));
      var program = programs.find(function (p) { return p.id === id; });
      showMode('apps');
      if (program && isFileProgram(program)) openFile('p', id);
      else if (program) openRun(id);
      else if (datasets.some(function (d) { return d.id === id; })) openFile('d', id);
      else openFile('p', id);
      return true;
    }
    if ($('exp-space') && !$('exp-space').hidden && (h === 'programs' || h === '')) closeSpace();
    else if (h === 'programs' || h === '') showList();
    return false;
  }

  function appendSpaceLog(line) {
    var log = $('exp-space-log');
    if (!log) return;
    log.textContent = (log.textContent ? log.textContent + '\n\n' : '') + line;
    log.scrollTop = log.scrollHeight;
  }

  function act(name) {
    if (!window.DaiSpace) return;
    pushGate();
    var line = '';
    if (name === 'jump') line = DaiSpace.jump();
    else if (name === 'sit') line = DaiSpace.pose('sit');
    else if (name === 'lay') line = DaiSpace.pose('lay');
    else if (name === 'take') line = DaiSpace.take();
    else if (name === 'left' || name === 'right') line = DaiSpace.hand(name);
    else if (name === 'pack') { openChest('public'); line = ''; }
    else if (name === 'chest') { openChest('private'); line = ''; }
    if (line) appendSpaceLog(line);
    refreshInv();
  }

  var pendingPlan = null;
  var pendingPay = null;

  function isSceneAsk(say) {
    return /\b(make|turn|change|add|create|build|place|spawn|put|give)\b/i.test(say);
  }

  function isConfirm(say) {
    return /^(yes|yeah|yep|ok|okay|add it|use it|place it|do it|add them|use them)\b/i.test(String(say || '').trim());
  }

  function isDismiss(say) {
    return /^(no|nope|cancel|dismiss|stop|not now)\b/i.test(String(say || '').trim());
  }

  function planNeedsPreview(plan) {
    if (!plan) return false;
    return !!((plan.models && plan.models.length) || (plan.sounds && plan.sounds.length) || (plan.textures && plan.textures.length));
  }

  function hideMedia() {
    var box = $('exp-media');
    if (!box) return;
    box.hidden = true;
    box.textContent = '';
  }

  function paramBits(params) {
    if (!params) return '';
    var bits = [];
    if (params.scale) bits.push('scale ' + params.scale);
    if (params.animation) bits.push('animation ' + params.animation);
    if (params.loop) bits.push('loop');
    if (params.volume != null) bits.push('volume ' + params.volume);
    if (params.tint) bits.push(params.tint);
    if (params.mechanics) bits.push(params.mechanics);
    return bits.join(', ');
  }

  function playCard(card) {
    if (!card || card.kind !== 'sound' || !card.url) return;
    try {
      var audio = new Audio(card.url);
      if (card.parameters && card.parameters.volume != null) audio.volume = Number(card.parameters.volume);
      audio.loop = !!(card.parameters && card.parameters.loop);
      audio.play().catch(function () {});
    } catch (e) { /* this browser blocked playback */ }
  }

  function loadTexture(card) {
    if (!card || card.kind !== 'texture' || !card.url || typeof Image !== 'function') return;
    var image = new Image();
    image.onload = function () {
      if (window.DaiSpace && DaiSpace.setFloor) DaiSpace.setFloor(image);
      if (window.DaiSpace && DaiSpace.paintTexture) DaiSpace.paintTexture(card.file || card.title, image);
    };
    image.src = card.url;
  }

  function unityPayload(plan) {
    function flat(card) {
      var params = card.parameters || {};
      var url = card.url || '';
      if (url.charAt(0) === '/') url = location.origin + url;
      return {
        kind: card.kind || '',
        url: url,
        file: card.file || '',
        loader: card.loader || '',
        animation: params.animation || plan.animation || '',
        scale: params.scale || 1,
        loop: !!params.loop,
        volume: params.volume == null ? 1 : params.volume,
        tint: params.tint || '',
        mechanics: params.mechanics || plan.mechanics || '',
      };
    }
    return {
      title: plan.title || '',
      scene: plan.scene || '',
      animation: plan.animation || '',
      mechanics: plan.mechanics || '',
      models: (plan.models || []).map(flat),
      sounds: (plan.sounds || []).map(flat),
      textures: (plan.textures || []).map(flat),
    };
  }

  function pushUnity(plan) {
    var frame = $('exp-unity');
    if (!frame || frame.hidden || !frame.contentWindow || !plan) return;
    try {
      frame.contentWindow.postMessage({ type: 'dai-space-plan', plan: unityPayload(plan) }, location.origin);
    } catch (e) { /* the player is not up yet */ }
  }

  function placeCard(card) {
    if (!window.DaiSpace) return;
    var line = DaiSpace.placeShared ? DaiSpace.placeShared(card) : (DaiSpace.placeModel ? DaiSpace.placeModel(card.title || card.file) : '');
    if (line) {
      appendSpaceLog(line);
      recordSay(line, 'space');
    }
    if (card.kind === 'sound') playCard(card);
    if (card.kind === 'texture') loadTexture(card);
  }

  function commitPlan(plan) {
    pendingPlan = null;
    hideMedia();
    if (!window.DaiSpace || !plan) return;
    var line = DaiSpace.applyPlan ? DaiSpace.applyPlan(plan) : '';
    if (line) {
      appendSpaceLog(line);
      recordSay(line, 'space');
    }
    (plan.sounds || []).forEach(playCard);
    (plan.textures || []).forEach(loadTexture);
    pushUnity(plan);
  }

  function showMedia(plan) {
    var box = $('exp-media');
    if (!box) return;
    box.textContent = '';
    box.hidden = false;
    var title = document.createElement('p');
    title.textContent = (plan.title || 'Scene') + ' — preview. Add it, or say yes.';
    box.appendChild(title);
    (plan.lines || []).forEach(function (text) {
      var line = document.createElement('p');
      line.textContent = text;
      box.appendChild(line);
    });
    function addPreview(card) {
      var row = document.createElement('p');
      row.textContent = (card.kind || 'file') + ' ' + (card.file || card.title || '') + (paramBits(card.parameters) ? ' · ' + paramBits(card.parameters) : '');
      box.appendChild(row);
      if (card.kind === 'sound' && card.url) {
        var audio = document.createElement('audio');
        audio.controls = true;
        audio.src = card.url;
        if (card.parameters && card.parameters.volume != null) audio.volume = Number(card.parameters.volume);
        box.appendChild(audio);
        audio.play().catch(function () {});
      }
      if (card.kind === 'texture' && card.url) {
        var img = document.createElement('img');
        img.alt = card.file || card.title || 'texture';
        img.src = card.url;
        box.appendChild(img);
      }
    }
    (plan.models || []).forEach(addPreview);
    (plan.sounds || []).forEach(addPreview);
    (plan.textures || []).forEach(addPreview);
    var actions = document.createElement('div');
    actions.className = 'exp-space-row';
    var add = document.createElement('button');
    add.type = 'button';
    add.className = 'exp-home-btn';
    add.textContent = t('exp.model.add', 'Add to this space');
    add.addEventListener('click', function () {
      var pay = pendingPay;
      var prompt = plan.prompt || 'scene';
      pendingPay = null;
      commitPlan(plan);
      if (pay) savePaidScene(prompt, pay);
    });
    var skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'exp-view';
    skip.textContent = t('exp.share.close', 'Close');
    skip.addEventListener('click', function () {
      pendingPlan = null;
      hideMedia();
      var line = 'Left it out of the scene.';
      appendSpaceLog(line);
      recordSay(line, 'space');
    });
    actions.appendChild(add);
    actions.appendChild(skip);
    box.appendChild(actions);
  }

  function askScene(say) {
    var btn = $('exp-speak');
    if (btn) btn.textContent = t('exp.space.sending', 'Asking…');
    return fetch(API + '/api/space/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ prompt: say }),
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
        return data && data.plan;
      });
    }).then(function (plan) {
      if (btn) btn.textContent = t('exp.space.speak', 'Speak');
      return plan;
    }).catch(function () {
      if (btn) btn.textContent = t('exp.space.speak', 'Speak');
      return null;
    });
  }

  function finishLocal(say) {
    if (window.DaiSpace && DaiSpace.interpret) {
      var made = DaiSpace.interpret(say);
      if (made) {
        appendSpaceLog(made);
        recordSay(made, 'space');
        setSpeak('exp.space.speak', 'Speak');
        return;
      }
    }
    sendSpaceChat(say);
  }

  function payCurrency() {
    var sel = $('exp-pay');
    return (sel && sel.value) || 'DAI';
  }

  function payForSpace(say) {
    var payer = myAddress() || nodeWallet;
    return fetch(API + '/api/space/quote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        space: spaceAddress,
        prompt: say,
        currency: payCurrency(),
        mode: spacePrivate ? 'private' : 'public',
        payer: payer,
      }),
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error((data && (data.error || (data.quote && data.quote.error))) || ('HTTP ' + r.status));
        return data.quote;
      });
    }).then(function (quote) {
      if (!quote || quote.error) throw new Error((quote && quote.error) || 'no quote');
      if (quote.tasks && quote.tasks.length > 1) {
        appendSpaceLog(quote.tasks.map(function (row) {
          return row.task + ' → ' + (row.peer || 'this node');
        }).join('\n'));
      }
      return fetch(API + '/api/wallet/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          from: quote.payer,
          to: quote.payTo,
          amount: quote.fee.display,
          currency: quote.currency,
          memo: ('space ' + say).slice(0, 120),
          idempotencyKey: 'space:' + quote.payer + ':' + Date.now() + ':' + say.slice(0, 48),
        }),
      }).then(function (r) {
        return r.json().then(function (data) {
          if (!r.ok || !data || !data.txHash) throw new Error((data && data.error) || 'payment failed');
          appendSpaceLog('Paid ' + quote.fee.display + ' ' + quote.currency + '. ' + data.txHash);
          lastPayment = { txHash: data.txHash, payer: quote.payer, currency: quote.currency, mode: quote.mode, prompt: say };
          return lastPayment;
        });
      });
    });
  }

  function rememberReceipt(say, paid) {
    return fetch(API + '/api/space/receipt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ space: spaceAddress, prompt: say, payment: paid }),
    }).catch(function () {});
  }

  function serverApply(say, paid) {
    return fetch(API + '/api/space/apply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ space: spaceAddress, prompt: say, payment: paid }),
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
        if (window.DaiSpace && data.scene) DaiSpace.importState(data.scene, spaceAddress);
        if (data.line) {
          appendSpaceLog(data.line);
          recordSay(data.line, 'space');
        }
      });
    });
  }

  function savePaidScene(say, paid) {
    if (!window.DaiSpace || !DaiSpace.exportState || !paid) return Promise.resolve();
    return fetch(API + '/api/space/scene', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        space: spaceAddress,
        prompt: say,
        payment: paid,
        state: DaiSpace.exportState(),
      }),
    }).then(function (r) {
      return r.json().then(function (data) {
        if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
      });
    });
  }

  function afterPaid(say, paid) {
    if (pendingPlan && isConfirm(say)) {
      var prompt = pendingPlan.prompt || say;
      var earlier = pendingPay;
      pendingPay = null;
      commitPlan(pendingPlan);
      return savePaidScene(say, paid).then(function () {
        if (earlier && earlier.txHash !== paid.txHash) return rememberReceipt(prompt, earlier);
      });
    }
    if (pendingPlan && isDismiss(say)) {
      var earlierNo = pendingPay;
      var promptNo = pendingPlan.prompt || say;
      pendingPay = null;
      pendingPlan = null;
      hideMedia();
      var skipped = 'Left it out of the scene.';
      appendSpaceLog(skipped);
      recordSay(skipped, 'space');
      return rememberReceipt(say, paid).then(function () {
        if (earlierNo && earlierNo.txHash !== paid.txHash) return rememberReceipt(promptNo, earlierNo);
      });
    }
    var mutates = isSceneAsk(say) || /\b(remove|delete|clear|empty)\b/i.test(say);
    if (window.DaiSpace && isSceneAsk(say) && (gate().create || gate().owner)) {
      return askScene(say).then(function (plan) {
        if (planNeedsPreview(plan)) {
          pendingPlan = plan;
          pendingPay = paid;
          showMedia(plan);
          var line = (plan.lines && plan.lines[0]) || 'Preview is ready. Say yes to add it.';
          appendSpaceLog(line);
          recordSay(line, 'space');
          return;
        }
        return serverApply(say, paid);
      });
    }
    if (mutates) return serverApply(say, paid);
    sendSpaceChat(say);
    return rememberReceipt(say, paid);
  }

  function sendSpace(text) {
    var say = String(text || '').trim();
    if (!say) return;
    if (!spaceHosted) {
      appendSpaceLog(t('exp.space.unhosted', 'This address has no space. A space runs only on the node that holds the wallet.'));
      return;
    }
    pushGate();
    appendSpaceLog(say);
    recordSay(say, 'player');
    $('exp-say').value = '';
    var mutates = isSceneAsk(say) || /\b(remove|delete|clear|empty)\b/i.test(say);
    var confirmsEdit = pendingPlan && isConfirm(say);
    if ((mutates || confirmsEdit) && !gate().owner && !gate().create) {
      if (confirmsEdit) {
        appendSpaceLog('Visitors cannot create here. You can look and use what is already here.');
        setSpeak('exp.space.speak', 'Speak');
        return;
      }
      finishLocal(say);
      return;
    }
    if (!mutates && !gate().owner && !gate().talk) {
      sendSpaceChat(say);
      return;
    }
    setSpeak('exp.space.sending', 'Asking…');
    payForSpace(say).then(function (paid) {
      return afterPaid(say, paid);
    }).catch(function (e) {
      appendSpaceLog(e.message || 'payment failed');
    }).then(function () {
      setSpeak('exp.space.speak', 'Speak');
    });
  }

  function sendSpaceChat(say) {
    if (!gate().talk) {
      var blocked = t('exp.access.noTalk', 'Visitors cannot talk here.');
      appendSpaceLog(blocked);
      recordSay(blocked, 'space');
      setSpeak('exp.space.speak', 'Speak');
      return;
    }
    var speakBtn = $('exp-speak');
    if (speakBtn) speakBtn.textContent = t('exp.space.sending', 'Asking…');
    fetch(API + '/chat/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        message: say,
        history: [{ role: 'system', content: 'You speak as this room. Answer in one or two sentences.' }].concat(spaceHistory),
        private: spacePrivate,
      }),
    }).then(function (r) {
      return r.text().then(function (text) {
        try { return { ok: r.ok, data: JSON.parse(text) }; }
        catch (e) { throw new Error(text ? text.replace(/\s+/g, ' ').slice(0, 180) : ('HTTP ' + r.status)); }
      });
    })
      .then(function (res) {
        var reply = (res.data && (res.data.message || res.data.error)) || t('exp.noresults', 'No results for');
        spaceHistory.push({ role: 'user', content: say });
        spaceHistory.push({ role: 'assistant', content: String(reply) });
        if (spaceHistory.length > 12) spaceHistory = spaceHistory.slice(-12);
        appendSpaceLog(String(reply));
        recordSay(String(reply), 'space');
      })
      .catch(function (e) { appendSpaceLog(e.message || 'ask failed'); })
      .then(function () {
        if (speakBtn) speakBtn.textContent = t('exp.space.speak', 'Speak');
      });
  }

  function setSpeak(key, fallback) {
    var speakBtn = $('exp-speak');
    if (speakBtn) speakBtn.textContent = t(key, fallback);
  }

  var expMicRec = null;
  var expMicRecorder = null;
  var expMicTimer = null;

  function setExpMic(on) {
    var btn = $('exp-mic');
    if (!btn) return;
    btn.classList.toggle('is-listening', !!on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }

  function fillSay(text) {
    var input = $('exp-say');
    if (!input || !text) return;
    var cur = input.value || '';
    input.value = cur && !/\s$/.test(cur) ? (cur + ' ' + text) : (cur + text);
    input.focus();
  }

  var expMicSession = null;

  function wavBlob(chunks, sampleRate) {
    var length = 0;
    for (var i = 0; i < chunks.length; i++) length += chunks[i].length;
    var bytes = new ArrayBuffer(44 + length * 2);
    var view = new DataView(bytes);
    function writeStr(offset, str) {
      for (var n = 0; n < str.length; n++) view.setUint8(offset + n, str.charCodeAt(n));
    }
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + length * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, length * 2, true);
    var offset = 44;
    for (var c = 0; c < chunks.length; c++) {
      var samples = chunks[c];
      for (var s = 0; s < samples.length; s++) {
        var x = samples[s];
        if (x > 1) x = 1;
        else if (x < -1) x = -1;
        view.setInt16(offset, x < 0 ? x * 0x8000 : x * 0x7fff, true);
        offset += 2;
      }
    }
    return new Blob([bytes], { type: 'audio/wav' });
  }

  function stopExpMicRecorder() {
    if (expMicTimer) { clearTimeout(expMicTimer); expMicTimer = null; }
    if (expMicRecorder && expMicRecorder.state !== 'inactive') {
      try { expMicRecorder.stop(); } catch (e) { /* already stopped */ }
    }
    if (expMicSession) {
      var session = expMicSession;
      expMicSession = null;
      session.finish();
    }
  }

  function transcribeSameOrigin(file) {
    return fetch(API + '/chat/ask', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        message: '/transcribe',
        private: true,
        task: 'transcribe',
        attachments: [{ name: file.name || 'voice.webm', mime: file.mime || 'audio/webm', dataUrl: file.dataUrl }],
      }),
    }).then(function (r) {
      return r.text().then(function (text) {
        var data = {};
        try { data = JSON.parse(text); } catch (e) { data = { error: text.slice(0, 180) }; }
        if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
        return String(data.message || '').trim();
      });
    });
  }

  function transcribeViaParent(file) {
    var id = 'v' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        window.removeEventListener('message', onMsg);
        reject(new Error('Voice transcription timed out'));
      }, 60000);
      function onMsg(event) {
        var data = event.data || {};
        if (!data || data.type !== 'dai-voice-text' || data.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        if (data.error) reject(new Error(data.error));
        else resolve(String(data.text || '').trim());
      }
      window.addEventListener('message', onMsg);
      window.parent.postMessage({
        type: 'dai-voice', id: id,
        dataUrl: file.dataUrl, mime: file.mime || 'audio/webm', name: file.name || 'voice.webm',
      }, '*');
    });
  }

  function deliverVoice(file) {
    if (window.parent && window.parent !== window) return transcribeViaParent(file);
    return transcribeSameOrigin(file);
  }

  function deliverWav(blob) {
    if (!blob || !blob.size) return;
    if (blob.size > 900000) { appendSpaceLog('That recording is too long. Try a shorter phrase.'); return; }
    var reader = new FileReader();
    reader.onload = function () {
      deliverVoice({ dataUrl: reader.result, mime: 'audio/wav', name: 'voice.wav' })
        .then(function (text) { if (text) fillSay(text); })
        .catch(function (e) { appendSpaceLog(e.message || 'Transcription failed'); });
    };
    reader.onerror = function () { appendSpaceLog('Could not read the recording'); };
    reader.readAsDataURL(blob);
  }

  function startExpMicRecorder() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return Promise.reject(new Error('Microphone unavailable'));
    }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return Promise.reject(new Error('Microphone unavailable'));
    return navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
      var ctx = new AC();
      var source = ctx.createMediaStreamSource(stream);
      var processor = ctx.createScriptProcessor(4096, 1, 1);
      var mute = ctx.createGain();
      mute.gain.value = 0;
      var chunks = [];
      var step = ctx.sampleRate / 16000;
      var pos = 0;
      var done = false;
      processor.onaudioprocess = function (e) {
        if (done) return;
        var input = e.inputBuffer.getChannelData(0);
        var out = [];
        var at = pos;
        while (at < input.length) {
          out.push(input[Math.floor(at)]);
          at += step;
        }
        pos = at - input.length;
        if (out.length) chunks.push(out);
      };
      source.connect(processor);
      processor.connect(mute);
      mute.connect(ctx.destination);
      expMicSession = {
        finish: function () {
          if (done) return;
          done = true;
          try { processor.disconnect(); source.disconnect(); mute.disconnect(); } catch (e) { /* already stopped */ }
          stream.getTracks().forEach(function (t) { t.stop(); });
          try { ctx.close(); } catch (e) { /* already closed */ }
          setExpMic(false);
          deliverWav(wavBlob(chunks, 16000));
        },
      };
      setExpMic(true);
      expMicTimer = setTimeout(stopExpMicRecorder, 20000);
    });
  }

  function onExplorerMic() {
    if (expMicSession || (expMicRecorder && expMicRecorder.state === 'recording')) { stopExpMicRecorder(); return; }
    if (expMicRec) {
      try { expMicRec.onend = null; expMicRec.onerror = null; expMicRec.stop(); } catch (e) { /* already stopped */ }
      expMicRec = null;
      setExpMic(false);
      return;
    }
    var Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Rec) {
      startExpMicRecorder().catch(function (e) { setExpMic(false); appendSpaceLog(e.message || 'Microphone unavailable'); });
      return;
    }
    var rec = new Rec();
    expMicRec = rec;
    rec.lang = document.documentElement.lang || 'en';
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = function (event) {
      var said = '';
      for (var i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) said += event.results[i][0].transcript;
      }
      said = said.trim();
      if (said) fillSay(said);
    };
    rec.onerror = function (event) {
      var code = event && event.error;
      if (code === 'network' || code === 'service-not-allowed') {
        expMicRec = null;
        try { rec.abort(); } catch (e) { /* already stopped */ }
        startExpMicRecorder().catch(function (e) { setExpMic(false); appendSpaceLog(e.message || 'Microphone unavailable'); });
        return;
      }
      if (code === 'not-allowed' || code === 'aborted') {
        expMicRec = null;
        setExpMic(false);
      }
    };
    rec.onend = function () {
      if (expMicRec !== rec) return;
      expMicRec = null;
      setExpMic(false);
    };
    setExpMic(true);
    try { rec.start(); }
    catch (e) {
      expMicRec = null;
      startExpMicRecorder().catch(function (err) { setExpMic(false); appendSpaceLog(err.message || 'Microphone unavailable'); });
    }
  }

  function onSpeak() {
    var Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    var typed = ($('exp-say').value || '').trim();
    if (!Rec || typed) { sendSpace(typed); return; }
    if (recognition) {
      try { recognition.onend = null; recognition.onerror = null; recognition.stop(); } catch (e) { /* already stopped */ }
      recognition = null;
      setSpeak('exp.space.speak', 'Speak');
      return;
    }
    recognition = new Rec();
    recognition.lang = document.documentElement.lang || 'en';
    var sent = false;
    recognition.onresult = function (event) {
      var said = '';
      for (var i = event.resultIndex; i < event.results.length; i++) said += event.results[i][0].transcript;
      said = said.trim();
      if (!said) return;
      sent = true;
      $('exp-say').value = said;
      sendSpace(said);
    };
    recognition.onerror = function () {
      try { recognition.stop(); } catch (e) { /* already stopped */ }
      recognition = null;
      setSpeak('exp.space.speak', 'Speak');
    };
    recognition.onend = function () {
      recognition = null;
      if (!sent) setSpeak('exp.space.speak', 'Speak');
    };
    setSpeak('exp.space.listening', 'Listening…');
    try { recognition.start(); }
    catch (e) { recognition = null; setSpeak('exp.space.speak', 'Speak'); }
  }

  function aiVisible() {
    var ai = $('exp-ai');
    return ai && !ai.hidden;
  }

  function init() {
    $('go').addEventListener('click', runQuery);
    $('q').addEventListener('keydown', function (e) { if (e.key === 'Enter') runQuery(); });
    $('q').addEventListener('input', function () { if (modeName === 'apps') renderPrograms(); });
    $('tab-blocks').addEventListener('click', function () { showTab('blocks'); });
    $('tab-result').addEventListener('click', function () { showTab('result'); });
    $('mode-space').addEventListener('click', function () { showMode('space'); });
    $('mode-apps').addEventListener('click', function () { showMode('apps'); });
    $('mode-data').addEventListener('click', function () { showMode('data'); });
    if ($('exp-zoom-in')) $('exp-zoom-in').addEventListener('click', function () { if (window.DaiConstellation) DaiConstellation.zoomBy(1.25); });
    if ($('exp-zoom-out')) $('exp-zoom-out').addEventListener('click', function () { if (window.DaiConstellation) DaiConstellation.zoomBy(0.8); });
    if ($('exp-sky-visit')) $('exp-sky-visit').addEventListener('click', function () { if (window.DaiConstellation) DaiConstellation.visit(); });
    if ($('exp-sky-exit')) $('exp-sky-exit').addEventListener('click', leaveSkyFullscreen);
    if (window.DaiConstellation && DaiConstellation.setListener) {
      DaiConstellation.setListener(function (state) {
        var count = state && state.count ? state.count : 0;
        var index = state && state.index != null ? state.index : -1;
        var prev = $('exp-sky-prev');
        var next = $('exp-sky-next');
        if (prev) prev.disabled = count < 2 || index <= 0;
        if (next) next.disabled = count < 2 || index >= count - 1;
      });
    }
    if ($('exp-sky-prev')) $('exp-sky-prev').addEventListener('click', function () { if (window.DaiConstellation) DaiConstellation.step(-1); });
    if ($('exp-sky-next')) $('exp-sky-next').addEventListener('click', function () { if (window.DaiConstellation) DaiConstellation.step(1); });
    if ($('exp-share-copy')) $('exp-share-copy').addEventListener('click', copyShareAddress);
    if ($('exp-share-close')) $('exp-share-close').addEventListener('click', function () { $('exp-share-modal').hidden = true; });
    if ($('exp-chest-close')) $('exp-chest-close').addEventListener('click', function () { $('exp-chest-modal').hidden = true; });
    if ($('exp-shop')) $('exp-shop').addEventListener('click', openShop);
    if ($('exp-shop-close')) $('exp-shop-close').addEventListener('click', function () { $('exp-shop-modal').hidden = true; });
    if ($('exp-shop-save')) $('exp-shop-save').addEventListener('click', function () {
      var shop = shopState();
      var extra = String(($('exp-shop-accept') && $('exp-shop-accept').value) || '')
        .split(/[^A-Za-z0-9]+/).filter(Boolean);
      var name = ($('exp-shop-name') && $('exp-shop-name').value || '').trim();
      var items = (shop.items || []).slice();
      if (name) {
        items.push({
          id: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
          name: name,
          price: Number($('exp-shop-price') && $('exp-shop-price').value) || 0,
          currency: ($('exp-shop-currency') && $('exp-shop-currency').value) || 'DAI',
          prompt: ($('exp-shop-prompt') && $('exp-shop-prompt').value) || '',
          mechanic: ($('exp-shop-mechanic') && $('exp-shop-mechanic').value) || '',
          minutes: Number($('exp-shop-minutes') && $('exp-shop-minutes').value) || 0,
        });
      }
      saveShop({ accept: ['DAI'].concat(extra), items: items }).then(function () { renderShop(); });
    });
    var shopList = $('exp-shop-items');
    if (shopList) shopList.addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('[data-buy]') : null;
      if (!btn) return;
      buyShopItem(btn.getAttribute('data-buy'));
    });
    if ($('exp-compute-hide')) $('exp-compute-hide').addEventListener('click', function () { $('exp-compute').hidden = true; });
    $('view-cards').addEventListener('click', function () { setProgramView('cards'); });
    $('view-table').addEventListener('click', function () { setProgramView('table'); });
    $('exp-speak').addEventListener('click', onSpeak);
    if ($('exp-mic')) $('exp-mic').addEventListener('click', onExplorerMic);
    $('exp-space-fs').addEventListener('click', toggleSpaceFullscreen);
    ['ac-move', 'ac-talk', 'ac-create', 'ac-take'].forEach(function (id) {
      var box = $(id);
      if (!box) return;
      box.addEventListener('change', function () {
        var next = {
          move: $('ac-move').checked, talk: $('ac-talk').checked,
          create: $('ac-create').checked, take: $('ac-take').checked,
        };
        try { localStorage.setItem('dai.space.access.' + (spaceAddress || ''), JSON.stringify(next)); } catch (e) {}
        if (window.DaiSpace) DaiSpace.setAccess(next);
        pushGate();
        if (spaceHosted && spaceAddress) {
          fetch(API + '/api/space/scene', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ space: spaceAddress, access: next }),
          }).catch(function () {});
        }
      });
    });
    if ($('exp-as-visitor')) $('exp-as-visitor').addEventListener('click', function () {
      viewAsVisitor = !viewAsVisitor;
      pushGate();
    });
    Array.prototype.forEach.call(document.querySelectorAll('#exp-pad [data-hold]'), function (btn) {
      var code = btn.getAttribute('data-hold');
      function down(e) { e.preventDefault(); DaiSpace.hold(code, true); }
      function up() { DaiSpace.hold(code, false); }
      btn.addEventListener('pointerdown', down);
      btn.addEventListener('pointerup', up);
      btn.addEventListener('pointerleave', up);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#exp-pad [data-act]'), function (btn) {
      btn.addEventListener('click', function () { act(btn.getAttribute('data-act')); });
    });
    ['exp-space-log', 'exp-log-body'].forEach(function (id) {
      var log = $(id);
      if (!log) return;
      log.addEventListener('wheel', function (e) {
        var max = log.scrollHeight - log.clientHeight;
        if (max <= 0) return;
        e.preventDefault();
        e.stopPropagation();
        log.scrollTop = Math.max(0, Math.min(max, log.scrollTop + e.deltaY));
      }, { passive: false });
    });
    $('exp-say').addEventListener('keydown', function (e) { if (e.key === 'Enter') sendSpace($('exp-say').value); });
    $('exp-priv').addEventListener('click', function () {
      spacePrivate = !spacePrivate;
      $('exp-priv').textContent = spacePrivate ? t('exp.space.private', 'Private') : t('exp.space.public', 'Public');
    });
    if ($('exp-share')) $('exp-share').addEventListener('click', shareSpace);
    if ($('exp-hint')) $('exp-hint').addEventListener('click', function () {
      var pop = $('exp-hint-pop');
      if (pop) pop.hidden = !pop.hidden;
    });
    if ($('exp-ui-toggle')) $('exp-ui-toggle').addEventListener('click', function () {
      var frame = $('exp-space');
      if (!frame) return;
      var hidden = frame.classList.toggle('exp-ui-hidden');
      this.textContent = t(hidden ? 'exp.ui.show' : 'exp.ui.hide', hidden ? 'Show' : 'Hide');
    });
    if ($('exp-get-verified')) $('exp-get-verified').addEventListener('click', function () { location.hash = 'verify'; });
    if ($('exp-verify-evm')) $('exp-verify-evm').addEventListener('click', function () { openWallet('evm'); });
    if ($('exp-verify-sol')) $('exp-verify-sol').addEventListener('click', function () { openWallet('solana'); });
    if ($('exp-check')) $('exp-check').addEventListener('click', showProfiles);
    if ($('exp-log')) $('exp-log').addEventListener('click', openSayLog);
    if ($('exp-download-close')) $('exp-download-close').addEventListener('click', function () { $('exp-download-modal').hidden = true; });
    if ($('exp-profiles-close')) $('exp-profiles-close').addEventListener('click', function () { $('exp-profiles-modal').hidden = true; });
    if ($('exp-log-close')) $('exp-log-close').addEventListener('click', function () { $('exp-log-modal').hidden = true; });
    window.addEventListener('message', function (event) {
      var origin = event.origin || '';
      var trusted = origin === 'null' || origin === 'file://' || origin === window.location.origin;
      if (!trusted) {
        try {
          var host = new URL(origin).hostname;
          trusted = host === 'localhost' || host === '127.0.0.1';
        } catch (e) { trusted = false; }
      }
      if (!trusted) return;
      var data = event.data || {};
      if (data.type === 'dai-fullscreen') { applyHostFullscreen(!!data.on); return; }
      if (!data || data.type !== 'dai-me') return;
      rememberMe(data.address);
    });
    try {
      var fromUrl = validSpaceAddress(new URLSearchParams(location.search).get('me'));
      if (fromUrl) localStorage.setItem(ME_KEY, fromUrl);
    } catch (e) {}
    $('exp-fullscreen').addEventListener('click', function () {
      if (modeName === 'space' && document.documentElement.classList.contains('exp-sky-window')) {
        enterSkyFullscreen();
        return;
      }
      toggleFullscreen();
    });
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);

    var burger = document.getElementById('hamburger');
    var drawer = document.getElementById('mobile-drawer');
    if (burger && drawer) {
      burger.addEventListener('click', function () {
        burger.classList.toggle('open');
        drawer.classList.toggle('open');
      });
    }

    // Deep link: /explorer/?q=… or #dai1234… opens the chain view.
    // #home opens the space. #file/ opens a shared file. #run/ opens a program that runs here.
    var hash = location.hash.replace(/^#/, '');
    var spaceLink = hash === 'home' || hash === 'verify' || hash.indexOf('join/') === 0 || hash.indexOf('space/') === 0 || hash.indexOf('file/') === 0 || hash.indexOf('run/') === 0 || hash === 'programs';
    var qp = new URLSearchParams(location.search).get('q') || (spaceLink ? '' : hash);
    if (qp) {
      showMode('data');
      $('q').value = decodeURIComponent(qp);
      search();
    } else if (!spaceLink) {
      showMode('space');
    }
    loadPrograms();
    applyExplorerHash();
    window.addEventListener('hashchange', applyExplorerHash);

    // Re-render dynamic content when the visitor switches language.
    if (window.daiI18n && window.daiI18n.onChange) {
      window.daiI18n.onChange(function () {
        setFullscreenLabel();
        if ($('exp-space') && !$('exp-space').hidden) paintSpace();
        renderPrograms();
        if ($('view-blocks').style.display !== 'none') loadBlocks();
      });
    }

    loadStats();
    loadBlocks();
    setInterval(function () {
      if (aiVisible() && page === 0 && $('view-blocks').style.display !== 'none') {
        loadStats();
        loadBlocks();
      }
    }, 30000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
