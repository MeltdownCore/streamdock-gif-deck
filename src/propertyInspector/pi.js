/* Property Inspector for GIF Deck. Talks directly to Stream Controller over WebSocket. */
(function () {
  'use strict';

  const TILE_UUID = 'com.freebuff.streamdock.gifdeck.tile';
  const SPEED_VALUES = [0.5, 0.75, 1, 1.25, 1.5, 2];
  const MAX_UPLOAD = 32 * 1024 * 1024;
  const CHUNK_SIZE = 48 * 1024;

  const $ = (id) => document.getElementById(id);

  let ws = null;
  let uuid = '';
  let registerEvent = '';
  let actionUuid = TILE_UUID;
  let wsClosed = false;
  let latestStatus = null;
  let pendingWait = null; // { type, uploadId, expectedReceived, resolve, reject, timer }
  let localUpload = null; // { phase: 'uploading' | 'preparing', sent, total }
  let demoBusy = false;
  let pollTimer = null;
  let deckSignature = '';
  let message = { text: '', kind: '', source: '', timer: null };

  const els = {};

  function initElements() {
    const ids = [
      'deckPreview', 'deckGrid', 'coveredCount', 'totalCount', 'coverageLabel', 'coverageHint',
      'fileBtn', 'fileBtnText', 'fileInput', 'demoBtn', 'progress', 'progressBar', 'progressText',
      'gifName', 'gifDetail', 'pauseBtn', 'speedSelect', 'fitSelect', 'gapsCheck', 'status',
    ];
    for (const id of ids) els[id] = $(id);
  }

  // -------------------------------------------------------------------------
  // Messages
  // -------------------------------------------------------------------------
  function clearMessageTimer() {
    if (message.timer) { clearTimeout(message.timer); message.timer = null; }
  }

  function renderMessage() {
    const el = els.status;
    if (!el) return;
    el.textContent = message.text || '';
    el.className = 'status' + (message.kind ? ' ' + message.kind : '');
  }

  function clearMessage() {
    clearMessageTimer();
    message = { text: '', kind: '', source: '', timer: null };
    renderMessage();
  }

  function setLocalMessage(text, kind, autoClear) {
    clearMessageTimer();
    message = { text: text || '', kind: kind || '', source: 'local', timer: null };
    renderMessage();
    if (autoClear && text) {
      message.timer = setTimeout(() => {
        if (message.source === 'local' && message.text === text) clearMessage();
      }, 4500);
    }
  }

  function setServerMessage(text, kind) {
    clearMessageTimer();
    message = { text: text || '', kind: kind || '', source: 'server', timer: null };
    renderMessage();
  }

  function syncServerMessage(status) {
    if (message.source === 'local') return; // keep local progress/errors until the next user action
    if (status.error) setServerMessage(status.error, 'error');
    else if (status.note) setServerMessage(status.note, 'warn');
    else if (message.source === 'server') clearMessage();
  }

  function rawSend(obj) {
    if (!ws || ws.readyState !== 1) throw new Error('Not connected to Stream Controller.');
    ws.send(JSON.stringify(obj));
  }

  function sendToPlugin(payload) {
    rawSend({ event: 'sendToPlugin', action: actionUuid, context: uuid, payload });
  }

  function beginWait(type, uploadId, expectedReceived, timeoutMs) {
    if (pendingWait) {
      const old = pendingWait;
      pendingWait = null;
      clearTimeout(old.timer);
      old.reject(new Error('A new request replaced the pending one.'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingWait && pendingWait.timer === timer) {
          pendingWait = null;
          reject(new Error('Stream Controller did not answer in time. Try again.'));
        }
      }, timeoutMs);
      pendingWait = { type, uploadId, expectedReceived: expectedReceived || 0, resolve, reject, timer };
    });
  }

  function rejectPending(error) {
    if (!pendingWait) return;
    const p = pendingWait;
    pendingWait = null;
    clearTimeout(p.timer);
    p.reject(error);
  }

  async function requestWait(payload, type, uploadId, expectedReceived, timeoutMs) {
    const wait = beginWait(type, uploadId, expectedReceived, timeoutMs);
    try { sendToPlugin(payload); } catch (err) { rejectPending(err); }
    return wait;
  }

  function dispatchPluginPayload(payload) {
    const type = payload && payload.type;
    let consumed = false;

    if (pendingWait) {
      const p = pendingWait;
      const sameId = p.uploadId === null || payload.uploadId === undefined || payload.uploadId === p.uploadId;
      let settle = false;
      let ok = true;
      let errorMessage = '';

      if (type === 'error') {
        settle = true; ok = false; errorMessage = payload.message || 'The request failed.';
      } else if (type === p.type && sameId) {
        if (p.type === 'uploadAck') {
          if (Number(payload.received) >= p.expectedReceived) settle = true;
        } else {
          settle = true;
          ok = payload.ok !== false;
          errorMessage = payload.message || '';
        }
      } else if (type === 'uploadDone' && payload.ok === false && sameId && p.type !== 'uploadDone') {
        // The backend can abort an upload with uploadDone while we wait for an ack.
        settle = true; ok = false; errorMessage = payload.message || 'The upload failed.';
      }

      if (settle) {
        consumed = true;
        pendingWait = null;
        clearTimeout(p.timer);
        if (ok) p.resolve(payload);
        else p.reject(new Error(errorMessage || 'The request failed.'));
      }
    }

    if (type === 'status') {
      applyStatus(payload);
      return;
    }
    if (type === 'error' && !consumed && !localUpload && !demoBusy) {
      setLocalMessage(payload.message || 'The request failed.', 'error', false);
    }
  }

  // -------------------------------------------------------------------------
  // Status rendering
  // -------------------------------------------------------------------------
  function formatDuration(ms) {
    const n = Number(ms) || 0;
    if (n >= 60000) {
      const m = Math.floor(n / 60000);
      const s = Math.round((n % 60000) / 1000);
      return `${m}:${String(s).padStart(2, '0')} min`;
    }
    return (n / 1000).toFixed(n < 10000 ? 1 : 0) + ' s';
  }

  function renderDeck(cov) {
    const cols = Math.max(1, Math.min(6, Number(cov.cols) || 5));
    const rows = Math.max(1, Math.min(6, Number(cov.rows) || 3));
    const present = new Set();
    if (Array.isArray(cov.keys)) {
      for (const k of cov.keys) if (k && k.present) present.add(`${k.col},${k.row}`);
    }
    const signature = `${cols}x${rows}|${[...present].sort().join(';')}`;
    if (signature === deckSignature) return;
    deckSignature = signature;

    const grid = els.deckGrid;
    grid.textContent = '';
    grid.style.gridTemplateColumns = `repeat(${cols}, 18px)`;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const has = present.has(`${col},${row}`);
        const cell = document.createElement('span');
        cell.className = 'key-cell' + (has ? ' present' : '');
        cell.title = `Row ${row + 1}, column ${col + 1}: ${has ? 'ready' : 'empty'}`;
        grid.appendChild(cell);
      }
    }
    els.deckPreview.setAttribute(
      'aria-label',
      `${present.size} of ${cols * rows} GIF keys ready. The side info screen is not used.`
    );
  }

  function applyStatus(status) {
    latestStatus = status;
    const cov = status.coverage || { cols: 5, rows: 3, total: 15, used: 0, keys: [], missing: [] };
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
      hint.innerHTML = `<b>All ${cov.total} keys ready.</b> The side info screen is not touched.`;
    } else {
      const missing = Math.max(0, cov.total - cov.used);
      hint.classList.remove('hidden', 'ok');
      if (cov.total === 15) {
        hint.innerHTML = `<b>${missing} ${missing === 1 ? 'key is' : 'keys are'} still empty.</b> ` +
          'Fast setup: in Stream Controller open <b>Settings → Scenes</b>, choose <b>Import Scene</b>, ' +
          'and pick <b>GIF Deck.streamDockProfile</b>. You can also drag <b>Full Deck GIF</b> onto the empty keys.';
      } else {
        hint.innerHTML = `<b>${missing} ${missing === 1 ? 'key is' : 'keys are'} still empty.</b> ` +
          'Drag <b>Full Deck GIF</b> onto every key to complete the picture.';
      }
    }

    if (status.gif) {
      const frames = status.gif.frames === 1 ? '1 frame' : `${status.gif.frames} frames`;
      els.gifName.textContent = status.gif.name + (status.gif.demo ? ' (demo)' : '');
      els.gifDetail.textContent =
        `${status.gif.width} × ${status.gif.height} · ${frames} · ${formatDuration(status.gif.durationMs)} loop`;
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
    if (!demoBusy && !localUpload) {
      els.pauseBtn.textContent = status.paused ? 'Resume' : 'Pause';
      els.pauseBtn.setAttribute('aria-pressed', status.paused ? 'true' : 'false');
    }

    syncServerMessage(status);
    refreshUI();
  }

  function refreshUI() {
    const connected = !!(ws && ws.readyState === 1 && !wsClosed);
    const s = latestStatus;
    const serverBusy = !s || !!(s.phase === 'loading' || s.uploadBusy || s.upload);
    const locked = !connected || serverBusy || demoBusy || !!localUpload;

    els.fileBtn.disabled = locked;
    els.fitSelect.disabled = locked;
    els.gapsCheck.disabled = locked;
    els.speedSelect.disabled = locked;
    els.pauseBtn.disabled = locked || !s || !s.canPause;
    els.demoBtn.disabled = locked || !s || (!!s.gif && s.gif.demo && s.phase !== 'error');

    let fileLabel = 'Choose GIF…';
    if (localUpload && localUpload.phase === 'uploading') fileLabel = 'Uploading…';
    else if (demoBusy || (s && s.phase === 'loading' && !localUpload)) fileLabel = 'Preparing…';
    els.fileBtnText.textContent = fileLabel;

    let showProgress = false;
    let percent = 0;
    let progressLabel = '';
    if (localUpload) {
      showProgress = true;
      if (localUpload.phase === 'uploading') {
        percent = localUpload.total > 0 ? Math.round((localUpload.sent / localUpload.total) * 100) : 0;
        progressLabel = `Uploading ${percent}%…`;
      } else if (s && s.phase === 'loading') {
        percent = Math.round((s.progress || 0) * 100);
        progressLabel = `Preparing frames… ${percent}%`;
      } else {
        percent = 0;
        progressLabel = 'Finishing upload…';
      }
    } else if (demoBusy) {
      showProgress = true;
      percent = s && s.phase === 'loading' ? Math.round((s.progress || 0) * 100) : 0;
      progressLabel = percent > 0 ? `Preparing frames… ${percent}%` : 'Loading demo…';
    } else if (s && s.phase === 'loading') {
      showProgress = true;
      percent = Math.round((s.progress || 0) * 100);
      progressLabel = percent > 0 ? `Preparing frames… ${percent}%` : 'Loading GIF…';
    } else if (s && s.upload) {
      showProgress = true;
      percent = s.upload.size > 0 ? Math.round((s.upload.received / s.upload.size) * 100) : 0;
      progressLabel = `Uploading ${percent}%…`;
    }

    els.progress.classList.toggle('hidden', !showProgress);
    if (showProgress) {
      const clamped = Math.max(0, Math.min(100, percent));
      els.progressBar.style.width = clamped + '%';
      els.progressText.textContent = progressLabel;
      els.progress.setAttribute('aria-valuenow', String(clamped));
    }
  }

  // -------------------------------------------------------------------------
  // User actions
  // -------------------------------------------------------------------------
  function bytesToBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  async function uploadGif(file) {
    if (localUpload || demoBusy) return;
    clearMessage();
    localUpload = { phase: 'uploading', sent: 0, total: file.size };
    refreshUI();

    const uploadId = 'u' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
      await requestWait(
        { type: 'uploadStart', uploadId, name: file.name, size: file.size },
        'uploadReady', uploadId, 0, 10000
      );

      let offset = 0;
      while (offset < file.size) {
        const end = Math.min(offset + CHUNK_SIZE, file.size);
        const bytes = new Uint8Array(await file.slice(offset, end).arrayBuffer());
        await requestWait(
          { type: 'uploadChunk', uploadId, data: bytesToBase64(bytes) },
          'uploadAck', uploadId, end, 15000
        );
        offset = end;
        localUpload.sent = offset;
        refreshUI();
        // Give the panel a chance to repaint between chunks.
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      localUpload.phase = 'preparing';
      refreshUI();
      await requestWait({ type: 'uploadEnd', uploadId }, 'uploadDone', uploadId, 0, 180000);
      setLocalMessage('GIF saved. It now plays across all GIF Deck keys.', 'ok', true);
    } catch (err) {
      setLocalMessage((err && err.message) || 'The GIF could not be uploaded.', 'error', false);
    } finally {
      localUpload = null;
      refreshUI();
      try { sendToPlugin({ type: 'getStatus' }); } catch (_) { /* connection closed */ }
    }
  }

  async function handleFile(file) {
    if (!file || localUpload || demoBusy) return;
    clearMessage();
    if (!/\.gif$/i.test(file.name) && file.type !== 'image/gif') {
      setLocalMessage('Choose a .gif file.', 'error', false);
      return;
    }
    if (!file.size) {
      setLocalMessage('That file is empty.', 'error', false);
      return;
    }
    if (file.size > MAX_UPLOAD) {
      setLocalMessage('That GIF is larger than 32 MB. Choose a smaller GIF.', 'error', false);
      return;
    }
    try {
      const header = new Uint8Array(await file.slice(0, 6).arrayBuffer());
      const magic = String.fromCharCode.apply(null, header);
      if (magic !== 'GIF87a' && magic !== 'GIF89a') {
        setLocalMessage('That file is not a GIF. Choose a .gif file.', 'error', false);
        return;
      }
    } catch (_) {
      setLocalMessage('The file could not be read. Try again.', 'error', false);
      return;
    }
    await uploadGif(file);
  }

  async function handleUseDemo() {
    if (demoBusy || localUpload) return;
    clearMessage();
    demoBusy = true;
    refreshUI();
    els.pauseBtn.disabled = true;
    try {
      await requestWait({ type: 'useDemo' }, 'demoDone', null, 0, 180000);
      setLocalMessage('Demo animation is playing.', 'ok', true);
    } catch (err) {
      setLocalMessage((err && err.message) || 'Could not load the demo animation.', 'error', false);
    } finally {
      demoBusy = false;
      refreshUI();
      try { sendToPlugin({ type: 'getStatus' }); } catch (_) { /* connection closed */ }
    }
  }

  function handleOptionChange(patch) {
    clearMessage();
    try {
      sendToPlugin({ type: 'setOptions', options: patch });
    } catch (err) {
      setLocalMessage((err && err.message) || 'Could not change the setting.', 'error', false);
    }
  }

  function handlePauseClick() {
    clearMessage();
    try {
      sendToPlugin({ type: 'togglePause' });
    } catch (err) {
      setLocalMessage((err && err.message) || 'Could not change playback.', 'error', false);
    }
  }

  function bindControls() {
    els.fileBtn.addEventListener('click', () => {
      if (!els.fileBtn.disabled) els.fileInput.click();
    });
    els.fileInput.addEventListener('change', () => {
      const file = els.fileInput.files && els.fileInput.files[0];
      els.fileInput.value = '';
      if (file) void handleFile(file);
    });
    els.demoBtn.addEventListener('click', () => { void handleUseDemo(); });
    els.pauseBtn.addEventListener('click', handlePauseClick);
    els.fitSelect.addEventListener('change', () => handleOptionChange({ fit: els.fitSelect.value }));
    els.speedSelect.addEventListener('change', () => handleOptionChange({ speed: Number(els.speedSelect.value) }));
    els.gapsCheck.addEventListener('change', () => handleOptionChange({ gaps: els.gapsCheck.checked }));
  }

  // -------------------------------------------------------------------------
  // Stream Controller connection
  // -------------------------------------------------------------------------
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
    parseActionInfo(inActionInfo, inInfo);
    initElements();
    bindControls();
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
      rejectPending(new Error('Connection to Stream Controller closed.'));
      localUpload = null;
      demoBusy = false;
      if (!message.text) setLocalMessage('Connection closed. Reopen this settings panel.', 'error', false);
      refreshUI();
    };
  };
})();
