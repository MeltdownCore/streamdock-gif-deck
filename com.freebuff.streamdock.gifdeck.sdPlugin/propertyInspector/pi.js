'use strict';

const TILE_UUID = 'com.freebuff.streamdock.gifdeck.tile';
const SPEED_VALUES = [0.5, 0.75, 1, 1.25, 1.5, 2];
const MAX_UPLOAD = 32 * 1024 * 1024;
const CHUNK_SIZE = 48 * 1024;
const DEFAULT_MAX_ITEMS = 200;
const INTERVAL_SECS = [30, 60, 120, 300];
const FADE_VALUES = [0, 250, 500, 1000, 2000];

let ws = null;
let uuid = '';
let registerEvent = '';
let actionUuid = TILE_UUID;
let wsClosed = false;
let latestStatus = null;
let pendingWait = null;
let localUpload = null; // { phase, sent, total, target, fileIndex, fileCount }
let demoBusy = false;
let pollTimer = null;
let deckSignature = '';
let playlistSignature = '';
let activeTab = 'single';
let tabInitialized = false;
let message = {
  text: 'Loading GIF Deck…',
  kind: 'info',
  source: '',
  sticky: false,
  timer: null,
};
const els = {};

function $(id) { return document.getElementById(id); }

function initElements() {
  [
    'deckPreview', 'deckGrid', 'coveredCount', 'totalCount', 'coverageLabel', 'coverageHint',
    'fileBtn', 'fileBtnText', 'fileInput', 'demoBtn', 'progress', 'progressBar', 'progressText',
    'gifName', 'gifDetail', 'pauseBtn', 'speedSelect', 'fitSelect', 'gapsCheck', 'status',
    'headerSub', 'tabSingle', 'tabSaver', 'saverTabDot', 'panelSingle', 'panelSaver', 'footerHint',
    'saverStatePill', 'saverStatusMain', 'saverStatusSub', 'saverInterval', 'saverToggleBtn',
    'saverCount', 'saverEmpty', 'saverList', 'saverAddBtn', 'saverAddBtnText', 'saverFileInput',
    'saverProgress', 'saverProgressBar', 'saverProgressText', 'saverAutoStart', 'saverIdle',
    'saverScreenOff', 'saverFade', 'saverWakeFade',
  ].forEach((id) => { els[id] = $(id); });
}

// ---------------------------------------------------------------------------
// Panel messages
// ---------------------------------------------------------------------------
function showMessage() {
  els.status.textContent = message.text;
  els.status.className = 'status show ' + (message.kind || 'info');
}

function clearMessage() {
  if (message.timer) { clearTimeout(message.timer); message.timer = null; }
  message = { text: '', kind: 'info', source: '', sticky: false, timer: null };
  showMessage();
}

function setLocalMessage(text, kind, sticky) {
  if (message.timer) clearTimeout(message.timer);
  message = { text, kind: kind || 'info', source: 'local', sticky: !!sticky, timer: null };
  showMessage();
  if (!sticky) {
    message.timer = setTimeout(() => {
      if (message.source === 'local' && !message.sticky) clearMessage();
    }, 10000);
  }
}

function syncServerMessage(status) {
  if (message.source === 'local') return; // keep local progress/errors until the next user action
  const err = typeof status.error === 'string' ? status.error : '';
  const note = typeof status.note === 'string' ? status.note : '';
  if (err) {
    if (message.text !== err || message.source !== 'server' || message.kind !== 'error') {
      if (message.timer) { clearTimeout(message.timer); message.timer = null; }
      message = { text: err, kind: 'error', source: 'server', sticky: false, timer: null };
      showMessage();
    }
  } else if (note) {
    if (message.text !== note || message.source !== 'server' || message.kind !== 'warn') {
      if (message.timer) { clearTimeout(message.timer); message.timer = null; }
      message = { text: note, kind: 'warn', source: 'server', sticky: false, timer: null };
      showMessage();
    }
  } else if (message.source === 'server' || message.source === '') {
    clearMessage();
  }
}

// ---------------------------------------------------------------------------
// WebSocket to the plugin
// ---------------------------------------------------------------------------
function rawSend(obj) {
  if (!ws || ws.readyState !== 1) return false;
  try { ws.send(JSON.stringify(obj)); return true; } catch (_) { return false; }
}

function sendToPlugin(payload) {
  const ok = rawSend({ event: 'sendToPlugin', action: actionUuid, context: uuid, payload });
  if (!ok) throw new Error('Not connected to Stream Controller. Open the panel from the app.');
  return ok;
}

function settlePending(error) {
  if (!pendingWait) return false;
  const p = pendingWait;
  pendingWait = null;
  if (p.timer) clearTimeout(p.timer);
  p.reject(error);
  return true;
}

function dispatchPluginPayload(p) {
  if (!p || typeof p !== 'object') return;
  const w = pendingWait;
  const sameUpload = !!w && (!p.uploadId || p.uploadId === w.id);
  // An error reply or an aborted upload must settle the waiting step at once,
  // even when it arrives while waiting for a different reply type.
  if (w && sameUpload && (p.type === 'error' || (p.type === 'uploadDone' && p.ok === false))) {
    pendingWait = null;
    if (w.timer) clearTimeout(w.timer);
    w.reject(new Error(p.message || (p.type === 'error' ? 'The request failed.' : 'The upload failed.')));
    refreshUI();
    return;
  }
  if (w && sameUpload && p.type === w.expect) {
    pendingWait = null;
    if (w.timer) clearTimeout(w.timer);
    w.resolve(p);
    refreshUI();
    return;
  }
  if (p.type === 'status') { applyStatus(p); return; }
  if (p.type === 'uploadReady' || p.type === 'uploadAck') { refreshUI(); return; }
  if (p.type === 'uploadDone') {
    if (!p.ok) setLocalMessage(p.message || 'The upload failed.', 'error', false);
    refreshUI();
    return;
  }
  if (p.type === 'demoDone') {
    demoBusy = false;
    if (p.ok) setLocalMessage('Demo animation is playing. Choose a GIF when you want your own.', 'ok', true);
    else setLocalMessage(p.message || 'Could not load the demo GIF.', 'error', false);
    refreshUI();
    try { sendToPlugin({ type: 'getStatus' }); } catch (_) { /* ignore */ }
    return;
  }
  if (p.type === 'error') {
    // A rejected demo switch (for example, while another file is busy) must
    // release the panel lock and show the real reason.
    if (demoBusy) demoBusy = false;
    setLocalMessage(p.message || 'The request failed.', 'error', false);
    refreshUI();
  }
}

function parseActionInfo(inActionInfo, inInfo) {
  const parse = (value) => {
    try { return typeof value === 'string' ? JSON.parse(value) : value; } catch (_) { return null; }
  };
  const parsed = parse(inActionInfo) || parse(inInfo);
  if (parsed && typeof parsed.action === 'string' && parsed.action) actionUuid = parsed.action;
}

function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!ws || ws.readyState !== 1) return;
    try { sendToPlugin({ type: 'getStatus' }); } catch (_) { /* ignore */ }
  }, 1000);
}

window.connectElgatoStreamDeckSocket = function (inPort, inUUID, inRegisterEvent, inInfo, inActionInfo) {
  uuid = inUUID;
  registerEvent = inRegisterEvent;
  wsClosed = false;
  parseActionInfo(inActionInfo, inInfo);
  if (!els.fileBtn) { initElements(); bindControls(); }
  refreshUI();

  try {
    ws = new WebSocket('ws://127.0.0.1:' + inPort);
  } catch (_) {
    setLocalMessage('Could not connect to Stream Controller.', 'error', false);
    refreshUI();
    return;
  }

  ws.onopen = function () {
    if (wsClosed) return;
    try {
      ws.send(JSON.stringify({ event: registerEvent, uuid: uuid }));
      ws.send(JSON.stringify({ event: 'getGlobalSettings', context: uuid }));
      sendToPlugin({ type: 'getStatus' });
    } catch (_) { /* ignore */ }
    startPolling();
  };
  ws.onmessage = function (event) {
    let data;
    try { data = JSON.parse(event.data); } catch (_) { return; }
    if (!data || typeof data !== 'object') return;
    if (data.event === 'sendToPropertyInspector') dispatchPluginPayload(data.payload || {});
  };
  ws.onerror = function () {
    if (!wsClosed) setLocalMessage('Could not connect to Stream Controller.', 'error', false);
  };
  ws.onclose = function () {
    wsClosed = true;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    settlePending(new Error('Connection to Stream Controller closed.'));
    localUpload = null;
    demoBusy = false;
    if (!message.text) setLocalMessage('Connection closed. Reopen this settings panel.', 'error', false);
    refreshUI();
  };
};

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10240 ? 1 : 0) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
}

function formatDuration(ms) {
  const n = Number(ms) || 0;
  if (n >= 60000) {
    const m = Math.floor(n / 60000);
    const s = Math.round((n % 60000) / 1000);
    return m + ':' + String(s).padStart(2, '0') + ' min';
  }
  return (n / 1000).toFixed(n < 10000 ? 1 : 0) + ' s';
}

function formatCountdown(ms) {
  const secs = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function intervalLabel(sec) {
  const n = Number(sec) || 60;
  if (n === 60) return '1 minute';
  if (n < 60) return n + ' seconds';
  return Math.round(n / 60) + ' minutes';
}

function renderDeck(cov) {
  const cols = Math.max(1, Math.min(6, Number(cov.cols) || 5));
  const rows = Math.max(1, Math.min(6, Number(cov.rows) || 3));
  const present = new Set();
  if (Array.isArray(cov.keys)) {
    for (const k of cov.keys) if (k && k.present) present.add(k.col + ',' + k.row);
  }
  const signature = cols + 'x' + rows + '|' + [...present].sort().join(';');
  if (signature === deckSignature) return;
  deckSignature = signature;
  const grid = els.deckGrid;
  grid.textContent = '';
  grid.style.gridTemplateColumns = 'repeat(' + cols + ', 18px)';
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const has = present.has(col + ',' + row);
      const cell = document.createElement('span');
      cell.className = 'key-cell' + (has ? ' present' : '');
      cell.title = 'Row ' + (row + 1) + ', column ' + (col + 1) + ': ' + (has ? 'ready' : 'empty');
      grid.appendChild(cell);
    }
  }
  els.deckPreview.setAttribute('aria-label', present.size + ' of ' + (cols * rows) + ' GIF keys ready. The side info screen is not used.');
}

function applyProgressTo(container, bar, text, prog) {
  if (!container) return;
  container.classList.toggle('hidden', !prog.show);
  container.classList.toggle('indeterminate', !!(prog.show && prog.indeterminate));
  if (!prog.show) return;
  const clamped = Math.max(0, Math.min(100, Math.round(prog.percent)));
  bar.style.width = prog.indeterminate ? '' : clamped + '%';
  text.textContent = prog.label;
  container.setAttribute('aria-valuenow', prog.indeterminate ? '0' : String(clamped));
  container.setAttribute('aria-busy', prog.indeterminate ? 'true' : 'false');
}

function computeProgress(s) {
  const result = { show: false, percent: 0, label: '', indeterminate: false };
  const ss = (s && s.screensaver) || {};
  const saverActive = !!ss.active;
  if (localUpload) {
    result.show = true;
    const multi = localUpload.fileCount > 1;
    const prefix = multi ? 'File ' + (localUpload.fileIndex + 1) + ' of ' + localUpload.fileCount + ' · ' : '';
    if (localUpload.phase === 'uploading') {
      result.percent = localUpload.total > 0 ? (localUpload.sent / localUpload.total) * 100 : 0;
      result.label = prefix + 'Uploading ' + Math.round(result.percent) + '%…';
    } else if (localUpload.target === 'main' && s && s.phase === 'loading') {
      result.percent = (s.progress || 0) * 100;
      result.label = 'Preparing frames… ' + Math.round(result.percent) + '%';
    } else if (localUpload.target === 'playlist') {
      result.indeterminate = true;
      result.label = prefix + 'Checking file…';
    } else {
      result.label = 'Finishing upload…';
    }
  } else if (demoBusy) {
    result.show = true;
    result.percent = s && s.phase === 'loading' ? (s.progress || 0) * 100 : 0;
    result.label = result.percent > 0 ? 'Preparing frames… ' + Math.round(result.percent) + '%' : 'Loading demo…';
  } else if (s && s.phase === 'loading') {
    result.show = true;
    result.percent = (s.progress || 0) * 100;
    if (saverActive) {
      const count = Array.isArray(ss.items) ? ss.items.length : 0;
      const idx = Math.min(Math.max(0, Number(ss.index) || 0) + 1, Math.max(count, 1));
      result.label = 'Loading item ' + idx + ' of ' + Math.max(count, 1) + '…' +
        (result.percent > 0 ? ' ' + Math.round(result.percent) + '%' : '');
    } else {
      result.label = result.percent > 0
        ? 'Preparing frames… ' + Math.round(result.percent) + '%'
        : 'Loading GIF…';
    }
  } else if (s && s.upload) {
    result.show = true;
    const u = s.upload;
    result.percent = u.size > 0 ? (u.received / u.size) * 100 : 0;
    result.label = 'Uploading ' + Math.round(result.percent) + '%…';
  }
  return result;
}

function renderPlaylist(items, ss, saverActive, editLocked) {
  const activeIndex = saverActive ? Number(ss.index) : -1;
  const loading = !!(latestStatus && latestStatus.phase === 'loading' && saverActive);
  const signature = JSON.stringify({
    ids: items.map((it) => [it.id, it.name, it.kind, it.format, it.width, it.height, it.frames, it.durationMs]),
    activeIndex,
    loading,
    locked: editLocked,
  });
  if (signature === playlistSignature) return;
  playlistSignature = signature;
  const list = els.saverList;
  list.textContent = '';
  const hasItems = items.length > 0;
  els.saverEmpty.classList.toggle('hidden', hasItems);
  list.classList.toggle('hidden', !hasItems);
  items.forEach((item, i) => {
    const li = document.createElement('li');
    li.className = 'pl-item' + (activeIndex === i ? ' current' : '');
    const idx = document.createElement('span');
    idx.className = 'pl-index';
    idx.textContent = String(i + 1);
    li.appendChild(idx);
    const isGif = item.kind === 'gif' || item.format === 'gif';
    const badge = document.createElement('span');
    badge.className = 'pl-badge' + (isGif ? '' : ' img');
    badge.textContent = String(item.format || (isGif ? 'GIF' : 'IMG')).toUpperCase();
    li.appendChild(badge);
    const info = document.createElement('div');
    info.className = 'pl-info';
    const name = document.createElement('div');
    name.className = 'pl-name';
    name.textContent = item.name || (isGif ? 'Animation' : 'Image');
    name.title = item.name || '';
    info.appendChild(name);
    const meta = document.createElement('div');
    meta.className = 'pl-meta';
    const w = Number(item.width) || 0;
    const h = Number(item.height) || 0;
    const frames = Number(item.frames) || 1;
    let detail = w + ' × ' + h;
    if (isGif) detail += frames > 1 ? ' · ' + frames + ' frames · ' + formatDuration(item.durationMs) + ' loop' : ' · 1 frame';
    else detail += ' · still image';
    meta.appendChild(document.createTextNode(detail));
    if (activeIndex === i) {
      const now = document.createElement('span');
      now.className = 'pl-now';
      now.textContent = loading ? 'Loading…' : 'Now showing';
      meta.appendChild(now);
    }
    info.appendChild(meta);
    li.appendChild(info);
    const actions = document.createElement('div');
    actions.className = 'pl-actions';
    const makeBtn = (label, aria, cls, disabled, onClick) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'icon-btn' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.title = aria;
      b.setAttribute('aria-label', aria);
      b.disabled = disabled;
      b.addEventListener('click', onClick);
      return b;
    };
    actions.appendChild(makeBtn('↑', 'Move ' + (item.name || 'item') + ' up', '', editLocked || i === 0, () => {
      sendSaverCommand({ type: 'moveSaverItem', id: item.id, direction: 'up' });
    }));
    actions.appendChild(makeBtn('↓', 'Move ' + (item.name || 'item') + ' down', '', editLocked || i === items.length - 1, () => {
      sendSaverCommand({ type: 'moveSaverItem', id: item.id, direction: 'down' });
    }));
    actions.appendChild(makeBtn('✕', 'Remove ' + (item.name || 'item') + ' from the playlist', 'danger', editLocked, () => {
      sendSaverCommand({ type: 'removeSaverItem', id: item.id });
    }));
    li.appendChild(actions);
    list.appendChild(li);
  });
}

function applyStatus(status) {
  latestStatus = status;
  const cov = status.coverage || { cols: 5, rows: 3, total: 15, used: 0, keys: [], missing: [] };
  const ss = status.screensaver || {};
  renderDeck(cov);
  els.coveredCount.textContent = String(cov.used);
  els.totalCount.textContent = String(cov.total);
  const full = cov.total > 0 && cov.used >= cov.total;
  els.coverageLabel.textContent = full
    ? (cov.total === 15 ? 'all 15 keys ready' : 'all keys ready')
    : 'keys ready';
  const hint = els.coverageHint;
  if (full) {
    hint.classList.remove('hidden');
    hint.classList.add('ok');
    hint.innerHTML = '<b>All ' + cov.total + ' keys ready.</b> The side info screen is not touched.';
  } else {
    const missing = Math.max(0, cov.total - cov.used);
    hint.classList.remove('hidden', 'ok');
    if (cov.total === 15) {
      hint.innerHTML = '<b>' + missing + ' ' + (missing === 1 ? 'key is' : 'keys are') + ' still empty.</b> ' +
        'One <b>Full Deck GIF</b> key is enough: when the screensaver starts, the deck switches to the ' +
        '<b>GIF Deck Screensaver</b> scene to fill all 15 keys, and returns to your previous scene and page when it stops. ' +
        'If Stream Controller asks to install the bundled scene, choose <b>Install Profiles</b>. ' +
        (ss.profileTakeover === 'unavailable'
          ? 'The scene is still not installed: reinstall or update the plugin and choose <b>Install Profiles</b> when Stream Controller asks. '
          : '') +
        'For the main GIF, import <b>GIF Deck.streamDockProfile</b> or drag <b>Full Deck GIF</b> onto the empty keys.';
    } else {
      hint.innerHTML = '<b>' + missing + ' ' + (missing === 1 ? 'key is' : 'keys are') + ' still empty.</b> ' +
        'Drag <b>Full Deck GIF</b> onto every key to complete the picture.';
    }
  }

  const saverActive = !!ss.active;
  if (!tabInitialized && els.tabSingle) {
    tabInitialized = true;
    if (saverActive) setTab('saver');
  }

  if (saverActive) {
    const main = status.main || {};
    els.gifName.textContent = (main.name || 'Main GIF') + (main.demo ? ' (demo)' : '');
    els.gifDetail.textContent = 'Main GIF · plays when the screensaver stops';
  } else if (status.gif) {
    const isImage = status.gif.kind === 'image';
    const frames = status.gif.frames === 1 ? '1 frame' : status.gif.frames + ' frames';
    els.gifName.textContent = status.gif.name + (status.gif.demo ? ' (demo)' : '');
    if (isImage) {
      const fmt = String(status.gif.format || '').toUpperCase();
      els.gifDetail.textContent = status.gif.width + ' × ' + status.gif.height + ' · still image' + (fmt ? ' · ' + fmt : '');
    } else {
      els.gifDetail.textContent = status.gif.width + ' × ' + status.gif.height + ' · ' + frames +
        ' · ' + formatDuration(status.gif.durationMs) + ' loop' + (status.gif.bytes ? ' · ' + formatBytes(status.gif.bytes) : '');
    }
  } else if (status.phase === 'error') {
    els.gifName.textContent = 'No GIF loaded';
    els.gifDetail.textContent = '';
  } else if (!localUpload) {
    els.gifName.textContent = 'Preparing…';
    els.gifDetail.textContent = '';
  }

  const opts = status.options || {};
  if (document.activeElement !== els.fitSelect) els.fitSelect.value = opts.fit === 'fit' ? 'fit' : 'fill';
  if (document.activeElement !== els.speedSelect) {
    const speed = Number(opts.speed);
    els.speedSelect.value = String(SPEED_VALUES.includes(speed) ? speed : 1);
  }
  els.gapsCheck.checked = opts.gaps !== false;
  const intervalSec = INTERVAL_SECS.includes(Number(ss.intervalSec)) ? Number(ss.intervalSec) : 60;
  if (document.activeElement !== els.saverInterval) els.saverInterval.value = String(intervalSec);
  els.saverAutoStart.checked = ss.autoStart !== false;
  const idleMinutes = [1, 2, 3, 4, 5].includes(Number(ss.idleMinutes)) ? Number(ss.idleMinutes) : 2;
  if (document.activeElement !== els.saverIdle) els.saverIdle.value = String(idleMinutes);
  const rawScreenOff = Number(ss.screenOffMinutes);
  const screenOffMinutes = Number.isInteger(rawScreenOff) && rawScreenOff >= 0 && rawScreenOff <= 1440 ? rawScreenOff : 15;
  if (document.activeElement !== els.saverScreenOff) els.saverScreenOff.value = String(screenOffMinutes);
  const rawFade = Number(ss.fadeMs);
  const fadeMs = FADE_VALUES.includes(rawFade) ? rawFade : 500;
  if (document.activeElement !== els.saverFade) els.saverFade.value = String(fadeMs);
  const rawWakeFade = Number(ss.wakeFadeMs);
  const wakeFadeMs = FADE_VALUES.includes(rawWakeFade) ? rawWakeFade : 0;
  if (document.activeElement !== els.saverWakeFade) els.saverWakeFade.value = String(wakeFadeMs);
  if (!demoBusy && !localUpload) {
    els.pauseBtn.textContent = status.paused ? 'Resume' : 'Pause';
    els.pauseBtn.setAttribute('aria-pressed', status.paused ? 'true' : 'false');
  }

  syncServerMessage(status);
  refreshUI();
}

function refreshUI() {
  if (!els.fileBtn) return;
  const connected = !!(ws && ws.readyState === 1 && !wsClosed);
  const s = latestStatus;
  const ss = (s && s.screensaver) || {};
  const items = Array.isArray(ss.items) ? ss.items : [];
  const saverActive = !!ss.active;
  const maxItems = Number(ss.maxItems) || DEFAULT_MAX_ITEMS;
  const serverBusy = !s || !!(s.phase === 'loading' || s.uploadBusy || s.upload);
  const locked = !connected || serverBusy || demoBusy || !!localUpload;
  const editLocked = locked;

  // Single GIF tab
  els.fileBtn.disabled = locked;
  els.fitSelect.disabled = locked;
  els.gapsCheck.disabled = locked;
  els.speedSelect.disabled = locked;
  els.pauseBtn.disabled = locked || !s || !s.canPause;
  const mainDemo = saverActive ? !!(s && s.main && s.main.demo) : !!(s && s.gif && s.gif.demo);
  els.demoBtn.disabled = locked || !s || (mainDemo && s.phase !== 'error');
  let fileLabel = 'Choose GIF…';
  if (localUpload && localUpload.target === 'main') {
    fileLabel = localUpload.phase === 'uploading' ? 'Uploading…' : 'Preparing…';
  } else if (demoBusy || (s && s.phase === 'loading' && !localUpload && !saverActive)) {
    fileLabel = 'Preparing…';
  }
  els.fileBtnText.textContent = fileLabel;

  // Screensaver tab controls
  els.saverAddBtn.disabled = editLocked || items.length >= maxItems;
  els.saverInterval.disabled = editLocked;
  const autoStartOn = ss.autoStart !== false;
  els.saverAutoStart.disabled = editLocked;
  els.saverIdle.disabled = editLocked || !autoStartOn;
  els.saverScreenOff.disabled = editLocked;
  els.saverFade.disabled = editLocked;
  els.saverWakeFade.disabled = editLocked || Number(ss.screenOffMinutes) === 0;
  const switching = !!localUpload || demoBusy;
  els.saverToggleBtn.disabled = saverActive
    ? (!connected || switching)
    : (!connected || editLocked || items.length === 0);
  els.saverToggleBtn.textContent = saverActive ? 'Stop screensaver' : 'Start screensaver';
  els.saverToggleBtn.setAttribute('aria-pressed', saverActive ? 'true' : 'false');
  let addLabel = 'Add GIFs or images…';
  if (localUpload && localUpload.target === 'playlist') {
    const multi = localUpload.fileCount > 1;
    const prefix = multi ? 'File ' + (localUpload.fileIndex + 1) + ' of ' + localUpload.fileCount + ' · ' : '';
    addLabel = localUpload.phase === 'uploading' ? prefix + 'Uploading…' : prefix + 'Checking…';
  }
  els.saverAddBtnText.textContent = addLabel;
  els.saverTabDot.classList.toggle('hidden', !saverActive);

  // Screensaver banner
  els.saverStatePill.textContent = saverActive ? 'ON' : 'OFF';
  els.saverStatePill.classList.toggle('on', saverActive);
  const idx = Number(ss.index);
  const current = saverActive && idx >= 0 && idx < items.length ? items[idx] : null;
  const intervalText = intervalLabel(ss.intervalSec);
  let mainText = 'Screensaver is off';
  let subText = '';
  // Without the bundled profile only the GIF Deck keys reach this plugin.
  const fallbackOnly = ss.profileTakeover === 'unavailable';
  const stopHint = Number(ss.pressCount) >= 1
    ? (fallbackOnly ? 'Click the GIF Deck key again to stop.' : 'Click any deck key again to stop.')
    : (fallbackOnly ? 'Double-click the GIF Deck key to stop.' : 'Double-click any deck key to stop.');
  const takeoverHint = ss.profileTakeover === 'pending'
    ? ' · filling all 15 keys…'
    : ss.profileTakeover === 'active'
      ? ' · all 15 keys covered'
      : fallbackOnly
        ? ' · GIF Deck Screensaver scene is not installed; only GIF Deck keys show the screensaver'
        : '';
  if (saverActive && ss.displayOff) {
    mainText = 'Screen is off';
    const wakeHint = fallbackOnly ? 'Tap the GIF Deck key to wake the screensaver' : 'Tap any deck key to wake the screensaver';
    subText = wakeHint + (current ? ' · Item ' + (idx + 1) + ' of ' + items.length + ': ' + current.name : '') + '.';
  } else if (saverActive) {
    const screenOffText = Number(ss.screenOffInMs) > 0 ? ' · screen off in ' + formatCountdown(ss.screenOffInMs) : '';
    if (current) {
      if (s.phase === 'loading') {
        mainText = 'Loading screensaver item…';
        subText = 'Item ' + (idx + 1) + ' of ' + items.length + ': ' + current.name + takeoverHint + ' · ' + stopHint;
      } else {
        mainText = 'Screensaver is on';
        subText = 'Item ' + (idx + 1) + ' of ' + items.length + ': ' + current.name +
          ' · next in ' + formatCountdown(ss.nextChangeMs) + screenOffText + takeoverHint + ' · ' + stopHint;
      }
    } else {
      mainText = 'Screensaver is starting…';
      subText = items.length ? 'Item 1 of ' + items.length + takeoverHint + ' · ' + stopHint : '';
    }
  } else if (!items.length) {
    subText = 'Add GIFs or images, then press Start.';
  } else if (!s) {
    subText = 'Connecting…';
  } else if (s.phase === 'loading' && !localUpload && !demoBusy) {
    subText = 'Preparing the main GIF…';
  } else {
    const shownMinutes = [1, 2, 3, 4, 5].includes(Number(ss.idleMinutes)) ? Number(ss.idleMinutes) : 2;
    let idleText = '';
    if (autoStartOn) {
      if (ss.autoStartBlocked) idleText = ' · auto-start is off until restart';
      else idleText = ss.idleArmed && Number(ss.idleRemainingMs) > 0
        ? ' · auto-starts in ' + formatCountdown(ss.idleRemainingMs)
        : ' · auto-starts after ' + shownMinutes + ' min idle';
    }
    subText = 'Ready to loop ' + items.length + ' ' + (items.length === 1 ? 'item' : 'items') +
      ' every ' + intervalText + '. Press Start or any GIF key.' + idleText;
  }
  els.saverStatusMain.textContent = mainText;
  els.saverStatusSub.textContent = subText;
  els.saverCount.textContent = String(items.length);

  renderPlaylist(items, ss, saverActive, editLocked);

  const prog = computeProgress(s);
  applyProgressTo(els.progress, els.progressBar, els.progressText, prog);
  applyProgressTo(els.saverProgress, els.saverProgressBar, els.saverProgressText, prog);

  const stopFooter = fallbackOnly ? 'Double-click the GIF Deck key to stop it.' : 'Double-click any deck key to stop it.';
  if (activeTab === 'saver') {
    els.footerHint.innerHTML = '<b>Tip:</b> One <b>Full Deck GIF</b> key is enough. When the screensaver starts, the deck switches to the <b>GIF Deck Screensaver</b> scene on all 15 keys and returns to your previous scene and page when it stops. ' + stopFooter + ' With auto-start on, the playlist starts after the idle time.';
  } else if (saverActive) {
    els.footerHint.innerHTML = '<b>Screensaver is on.</b> ' + stopFooter + ' Then the main GIF returns.';
  } else {
    els.footerHint.innerHTML = '<b>Tip:</b> Press any GIF key to start the screensaver, or use Pause for the main GIF. One key covers all 15 keys when the screensaver runs.';
  }
}

function setTab(tab) {
  activeTab = tab === 'saver' ? 'saver' : 'single';
  if (!els.tabSingle) return;
  els.tabSingle.setAttribute('aria-selected', activeTab === 'single' ? 'true' : 'false');
  els.tabSaver.setAttribute('aria-selected', activeTab === 'saver' ? 'true' : 'false');
  els.tabSingle.tabIndex = activeTab === 'single' ? 0 : -1;
  els.tabSaver.tabIndex = activeTab === 'saver' ? 0 : -1;
  els.panelSingle.classList.toggle('hidden', activeTab !== 'single');
  els.panelSaver.classList.toggle('hidden', activeTab !== 'saver');
  refreshUI();
}

// ---------------------------------------------------------------------------
// Upload helpers
// ---------------------------------------------------------------------------
function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(out);
}

function requestWait(payload, expect, uploadId, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (pendingWait) { reject(new Error('Another upload step is still running.')); return; }
    try {
      sendToPlugin(payload);
    } catch (err) {
      reject(err);
      return;
    }
    const w = {
      expect,
      id: uploadId,
      resolve,
      reject,
      timer: setTimeout(() => {
        if (pendingWait === w) {
          pendingWait = null;
          reject(new Error('The upload timed out. Try again.'));
          refreshUI();
        }
      }, timeoutMs || 15000),
    };
    pendingWait = w;
  });
}

async function uploadOneFile(file, target, onPhase) {
  const uploadId = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  await requestWait({ type: 'uploadStart', uploadId, name: file.name, size: file.size, target }, 'uploadReady', uploadId, 15000);
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(offset + CHUNK_SIZE, file.size);
    const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
    await requestWait({ type: 'uploadChunk', uploadId, data: bytesToBase64(bytes) }, 'uploadAck', uploadId, 15000);
    offset = end;
    if (onPhase) onPhase('uploading', offset);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (onPhase) onPhase('preparing', file.size);
  await requestWait({ type: 'uploadEnd', uploadId }, 'uploadDone', uploadId, 180000);
}

async function uploadGif(file) {
  if (localUpload || demoBusy) return;
  clearMessage();
  localUpload = { phase: 'uploading', sent: 0, total: file.size, target: 'main', fileIndex: 0, fileCount: 1 };
  refreshUI();
  try {
    await uploadOneFile(file, 'main', (phase, sent) => {
      if (!localUpload) return;
      localUpload.phase = phase;
      if (phase === 'uploading') localUpload.sent = sent;
      refreshUI();
    });
    setLocalMessage('GIF saved. It now plays across all GIF Deck keys.', 'ok', true);
  } catch (err) {
    setLocalMessage((err && err.message) || 'The GIF could not be uploaded.', 'error', false);
  } finally {
    localUpload = null;
    refreshUI();
    try { sendToPlugin({ type: 'getStatus' }); } catch (_) { /* ignore */ }
  }
}

function handleFile(file) {
  if (!file) return;
  clearMessage();
  if (!/\.gif$/i.test(file.name || '') && file.type !== 'image/gif') {
    setLocalMessage('Choose a GIF file (.gif). Screensaver images go on the Screensaver tab.', 'error', false);
    return;
  }
  if (!file.size) { setLocalMessage('That GIF is empty.', 'error', false); return; }
  if (file.size > MAX_UPLOAD) {
    setLocalMessage('That GIF is ' + formatBytes(file.size) + '. The maximum is 32 MB.', 'error', false);
    return;
  }
  void uploadGif(file);
}

function isGifBytes(head) {
  if (head.length < 6) return false;
  const s = String.fromCharCode(head[0], head[1], head[2], head[3], head[4], head[5]);
  return s === 'GIF87a' || s === 'GIF89a';
}
function isPngBytes(head) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (head.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) if (head[i] !== sig[i]) return false;
  return true;
}
function isJpegBytes(head) {
  return head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
}

async function playlistFileProblem(file) {
  if (!file || !file.size) return 'the file is empty.';
  if (file.size > MAX_UPLOAD) return 'the file is larger than 32 MB.';
  const extOk = /\.(gif|png|jpe?g)$/i.test(file.name || '');
  const typeOk = ['image/gif', 'image/png', 'image/jpeg'].includes(file.type);
  if (!extOk && !typeOk) return 'choose a GIF, PNG or JPG file.';
  let head;
  try { head = new Uint8Array(await file.slice(0, 8).arrayBuffer()); } catch (_) { return 'the file could not be read.'; }
  if (!isGifBytes(head) && !isPngBytes(head) && !isJpegBytes(head)) return 'this is not a GIF, PNG or JPG file.';
  return '';
}

async function handlePlaylistFiles(fileList) {
  if (localUpload || demoBusy) return;
  const files = Array.from(fileList || []);
  if (!files.length) return;
  clearMessage();
  const ss = latestStatus && latestStatus.screensaver ? latestStatus.screensaver : {};
  const maxItems = Number(ss.maxItems) || DEFAULT_MAX_ITEMS;
  const currentCount = Array.isArray(ss.items) ? ss.items.length : 0;
  const slots = Math.max(0, maxItems - currentCount);
  const errors = [];
  const queue = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const problem = await playlistFileProblem(file);
    if (problem) { errors.push((file.name || 'File') + ': ' + problem); continue; }
    if (queue.length >= slots) {
      errors.push((file.name || 'File') + ': the playlist is full (' + maxItems + ' items).');
      continue;
    }
    queue.push(file);
  }
  if (!queue.length) {
    setLocalMessage(errors.join(' ') || 'No files were selected.', 'error', false);
    return;
  }
  let added = 0;
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    localUpload = { phase: 'uploading', sent: 0, total: file.size, target: 'playlist', fileIndex: i, fileCount: queue.length };
    refreshUI();
    try {
      await uploadOneFile(file, 'playlist', (phase, sent) => {
        if (!localUpload) return;
        localUpload.phase = phase;
        if (phase === 'uploading') localUpload.sent = sent;
        refreshUI();
      });
      added++;
    } catch (err) {
      errors.push((file.name || 'File') + ': ' + ((err && err.message) || 'the file could not be added.'));
    } finally {
      localUpload = null;
      refreshUI();
    }
  }
  if (added && !errors.length) {
    setLocalMessage('Added ' + added + ' ' + (added === 1 ? 'file' : 'files') + ' to the screensaver playlist.', 'ok', true);
  } else if (added) {
    setLocalMessage('Added ' + added + ' ' + (added === 1 ? 'file' : 'files') + '. Skipped: ' + errors.join(' '), 'warn', false);
  } else {
    setLocalMessage('Nothing was added. ' + errors.join(' '), 'error', false);
  }
  try { sendToPlugin({ type: 'getStatus' }); } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Controls
// ---------------------------------------------------------------------------
function handleOptionChange() {
  if (localUpload || demoBusy) return;
  clearMessage();
  try {
    sendToPlugin({
      type: 'setOptions',
      options: {
        fit: els.fitSelect.value,
        speed: Number(els.speedSelect.value),
        gaps: els.gapsCheck.checked,
      },
    });
  } catch (err) {
    setLocalMessage((err && err.message) || 'Could not save the setting.', 'error', false);
  }
}

function handlePauseClick() {
  if (localUpload || demoBusy) return;
  clearMessage();
  try { sendToPlugin({ type: 'togglePause' }); } catch (err) {
    setLocalMessage((err && err.message) || 'Could not change playback.', 'error', false);
  }
}

function handleUseDemo() {
  if (localUpload || demoBusy) return;
  clearMessage();
  demoBusy = true;
  refreshUI();
  try { sendToPlugin({ type: 'useDemo' }); } catch (err) {
    demoBusy = false;
    setLocalMessage((err && err.message) || 'Could not load the demo GIF.', 'error', false);
    refreshUI();
  }
}

function sendSaverCommand(payload) {
  clearMessage();
  try {
    sendToPlugin(payload);
  } catch (err) {
    setLocalMessage((err && err.message) || 'Could not change the screensaver.', 'error', false);
  }
}

function handleSaverToggleClick() {
  const active = !!(latestStatus && latestStatus.screensaver && latestStatus.screensaver.active);
  sendSaverCommand({ type: active ? 'stopScreensaver' : 'startScreensaver' });
}

function bindControls() {
  els.fileBtn.addEventListener('click', () => els.fileInput.click());
  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files && els.fileInput.files[0];
    els.fileInput.value = '';
    handleFile(file);
  });
  els.demoBtn.addEventListener('click', handleUseDemo);
  els.pauseBtn.addEventListener('click', handlePauseClick);
  els.speedSelect.addEventListener('change', handleOptionChange);
  els.fitSelect.addEventListener('change', handleOptionChange);
  els.gapsCheck.addEventListener('change', handleOptionChange);

  els.tabSingle.addEventListener('click', () => setTab('single'));
  els.tabSaver.addEventListener('click', () => setTab('saver'));
  els.tabSingle.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { setTab('saver'); els.tabSaver.focus(); e.preventDefault(); }
  });
  els.tabSaver.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { setTab('single'); els.tabSingle.focus(); e.preventDefault(); }
  });

  els.saverAddBtn.addEventListener('click', () => els.saverFileInput.click());
  els.saverFileInput.addEventListener('change', () => {
    const files = Array.from(els.saverFileInput.files || []);
    els.saverFileInput.value = '';
    void handlePlaylistFiles(files);
  });
  els.saverInterval.addEventListener('change', () => {
    sendSaverCommand({ type: 'setSaverOptions', intervalSec: Number(els.saverInterval.value) });
  });
  els.saverToggleBtn.addEventListener('click', handleSaverToggleClick);
  els.saverAutoStart.addEventListener('change', () => {
    sendSaverCommand({ type: 'setSaverOptions', autoStart: !!els.saverAutoStart.checked });
  });
  els.saverIdle.addEventListener('change', () => {
    sendSaverCommand({ type: 'setSaverOptions', idleMinutes: Number(els.saverIdle.value) });
  });
  els.saverScreenOff.addEventListener('change', () => {
    const raw = els.saverScreenOff.value.trim();
    if (raw === '') return;
    sendSaverCommand({ type: 'setSaverOptions', screenOffMinutes: Number(raw) });
  });
  els.saverFade.addEventListener('change', () => {
    sendSaverCommand({ type: 'setSaverOptions', fadeMs: Number(els.saverFade.value) });
  });
  els.saverWakeFade.addEventListener('change', () => {
    sendSaverCommand({ type: 'setSaverOptions', wakeFadeMs: Number(els.saverWakeFade.value) });
  });

  refreshUI();
}

initElements();
bindControls();
showMessage();
