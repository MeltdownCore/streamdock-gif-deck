'use strict';

/*
 * GIF Deck - Stream Controller / Stream Dock plugin backend.
 *
 * Runs on the Node.js 20 runtime built into Stream Controller. The only
 * bundled dependency is the MIT-licensed omggif decoder; WebSocket, PNG
 * encoding and file storage use Node's standard library.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WSClient } = require('./ws-client');
const {
  LIMITS,
  normalizeOptions,
  inspectGif,
  formatBytes,
  buildFrames,
} = require('./gif-engine');

const VERSION = '1.0.0';
const TILE_UUID = 'com.freebuff.streamdock.gifdeck.tile';
const FALLBACK_PLUGIN_UUID = 'com.freebuff.streamdock.gifdeck';
const DEMO_NAME = 'Demo animation';
const MAX_SPEEDS = LIMITS.speeds;
const UPLOAD_CHUNK_LIMIT = 128 * 1024; // raw bytes per chunk (the PI sends 48 KB)
const STALE_UPLOAD_MS = 120000;

const PLUGIN_ROOT = process.env.GIFDECK_PLUGIN_ROOT
  ? path.resolve(process.env.GIFDECK_PLUGIN_ROOT)
  : path.resolve(__dirname, '..');
const LOG_DIR = path.join(PLUGIN_ROOT, 'plugin', 'log');
const LOG_FILE = path.join(LOG_DIR, 'plugin.log');
const STATIC_DIR = path.join(PLUGIN_ROOT, 'static');
const DEMO_FILE = path.join(STATIC_DIR, 'demo.gif');
const SPLASH_DIR = path.join(STATIC_DIR, 'tiles');
const FALLBACK_TILE = path.join(STATIC_DIR, 'tile.png');

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------
function initLog() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, LOG_FILE + '.old');
    }
  } catch (_) { /* ignore */ }
}
function log(...args) {
  const line = `[${new Date().toISOString()}] ` + args.map((a) => {
    if (a instanceof Error) return a.stack || a.message;
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch (_) { return String(a); }
  }).join(' ');
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n', 'utf8');
  } catch (_) { /* ignore */ }
  try { console.error(line); } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Launch arguments
// ---------------------------------------------------------------------------
function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  const pref = flag + '=';
  const found = process.argv.find((a) => a.startsWith(pref));
  return found ? found.slice(pref.length) : undefined;
}

const PORT = Number(argValue('-port'));
const PLUGIN_UUID = argValue('-pluginUUID') || FALLBACK_PLUGIN_UUID;
const REGISTER_EVENT = argValue('-registerEvent') || 'registerPlugin';
let launchInfo = {};
try { launchInfo = JSON.parse(argValue('-info') || '{}'); } catch (_) { launchInfo = {}; }

// ---------------------------------------------------------------------------
// Paths and small helpers
// ---------------------------------------------------------------------------
function defaultDataDir() {
  const home = os.homedir();
  if (process.env.APPDATA) {
    return path.join(process.env.APPDATA, 'HotSpot', 'StreamDock', 'pluginData', 'com.freebuff.streamdock.gifdeck');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'HotSpot', 'StreamDock', 'pluginData', 'com.freebuff.streamdock.gifdeck');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'HotSpot', 'StreamDock', 'pluginData', 'com.freebuff.streamdock.gifdeck');
}

const DATA_DIR = process.env.GIFDECK_DATA_DIR ? path.resolve(process.env.GIFDECK_DATA_DIR) : defaultDataDir();
const GIFS_DIR = path.join(DATA_DIR, 'gifs');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

function cleanName(name) {
  let s = String(name === undefined || name === null ? '' : name)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > 90) s = s.slice(0, 87) + '...';
  return s || 'My GIF';
}

function toNonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    try { fs.copyFileSync(tmp, file); } finally { try { fs.unlinkSync(tmp); } catch (__) { /* ignore */ } }
  }
}

function freshState() {
  return {
    version: 1,
    gifId: '',
    gifName: DEMO_NAME,
    gifSize: 0,
    options: { fit: 'fill', gaps: true, speed: 1 },
  };
}

function normalizeStored(input) {
  const out = freshState();
  if (!input || typeof input !== 'object') return out;
  const id = typeof input.gifId === 'string' && /^[a-f0-9]{8,64}$/.test(input.gifId) ? input.gifId : '';
  out.gifId = id;
  out.gifName = id ? cleanName(input.gifName) : DEMO_NAME;
  out.gifSize = id ? Math.max(0, Math.min(LIMITS.maxSourceBytes, Math.floor(Number(input.gifSize) || 0))) : 0;
  out.options = normalizeOptions(input.options);
  return out;
}

function stateEquals(a, b) {
  return JSON.stringify(normalizeStored(a)) === JSON.stringify(normalizeStored(b));
}

function saveDiskState(snapshot) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    atomicWrite(STATE_FILE, JSON.stringify(normalizeStored(snapshot), null, 2));
  } catch (err) {
    log('Could not save state.json:', err.message);
  }
}

function loadDiskState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed && parsed.version === 1) return normalizeStored(parsed);
  } catch (_) { /* no state yet */ }
  return null;
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------
let state = freshState();
let diskStateExisted = false;
const loadedDiskState = loadDiskState();
if (loadedDiskState) {
  state = loadedDiskState;
  diskStateExisted = true;
}

let ws = null;
let connected = false;
let globalSettingsLoaded = false;
let startupStarted = false;

const instances = new Map(); // context -> { context, device, col, row, tileSize, isKeypad }
const devices = new Map(); // id -> { name, type, columns, rows }

let phase = 'loading'; // loading | ready | error
let statusNote = '';
let lastError = '';
let frameSet = null;
let activeMeta = { demo: true, name: DEMO_NAME, gifId: '' };
let currentFrameIndex = 0;
let runtimePaused = false;
let playTimer = null;
let frameDueAt = 0;

let buildSeq = 0;
let buildHandle = null;
let buildProgress = 0;
let lastProgressBroadcast = 0;
let geometryTimer = null;
let geometryRebuildPending = false;

let upload = null;
let uploadBusy = false;
let lastUploadBroadcast = 0;
// Property Inspector routing. The host sends propertyInspectorDidAppear and
// propertyInspectorDidDisappear with the action-instance context, and outgoing
// sendToPropertyInspector messages must use that context. The PI's own UUID
// (the context on incoming sendToPlugin) is only a fallback for hosts that
// never send propertyInspectorDidAppear.
const piActionContexts = new Set();
const piRequestContexts = new Set();
let piAppearSeen = false;
const splashUrls = new Map();

// ---------------------------------------------------------------------------
// Device layout and coverage
// ---------------------------------------------------------------------------
function registerDevice(id, info) {
  if (!id || !info || typeof info !== 'object') return;
  const size = info.size && typeof info.size === 'object' ? info.size : {};
  const columns = Number(size.columns || info.columns || 0);
  const rows = Number(size.rows || info.rows || 0);
  devices.set(String(id), {
    name: String(info.name || ''),
    type: info.type,
    columns: Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : 0,
    rows: Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 0,
  });
}

if (launchInfo && Array.isArray(launchInfo.devices)) {
  for (const d of launchInfo.devices) registerDevice(d && d.id, d);
}

function computeDeckConfig() {
  const keys = [...instances.values()].filter((i) => i.isKeypad);
  const deviceCounts = new Map();
  for (const inst of keys) deviceCounts.set(inst.device, (deviceCounts.get(inst.device) || 0) + 1);
  let deviceId = null;
  let bestCount = 0;
  for (const [dev, count] of deviceCounts) {
    if (count > bestCount) { bestCount = count; deviceId = dev; }
  }
  const info = deviceId ? devices.get(deviceId) : null;
  let cols = info && info.columns > 0 ? info.columns : 5;
  let rows = info && info.rows > 0 ? info.rows : 3;

  // The CN001 app can report an extra column for the non-pressable info
  // screen on the right. Never count that column as keys: the target deck is
  // the 15-key 5 x 3 grid, and only "Keypad" actions are tracked here.
  if (cols * rows > 15) {
    if (rows === 3) cols = 5;
    else if (cols === 3) rows = 5;
    else { cols = Math.min(cols, 5); rows = Math.min(rows, 3); }
  }
  const ident = `${deviceId || ''} ${info && info.name ? info.name : ''}`.toLowerCase();
  if (/cn001|xf-cn001|stream controller|soomfon/.test(ident)) { cols = 5; rows = 3; }
  cols = Math.max(1, Math.min(6, cols));
  rows = Math.max(1, Math.min(6, rows));

  let tileSize = LIMITS.defaultTile;
  const sizeCounts = new Map();
  for (const inst of keys) {
    if (deviceId && inst.device !== deviceId) continue;
    sizeCounts.set(inst.tileSize, (sizeCounts.get(inst.tileSize) || 0) + 1);
  }
  let bestSizeCount = 0;
  for (const [size, count] of sizeCounts) {
    if (count > bestSizeCount) { bestSizeCount = count; tileSize = size; }
  }
  return { deviceId, cols, rows, tileSize, total: cols * rows };
}

function computeCoverage(cfg) {
  const present = new Set();
  for (const inst of instances.values()) {
    if (!inst.isKeypad) continue;
    if (cfg.deviceId !== null && inst.device !== cfg.deviceId) continue;
    if (inst.col < cfg.cols && inst.row < cfg.rows) present.add(`${inst.col},${inst.row}`);
  }
  const keys = [];
  const missing = [];
  for (let row = 0; row < cfg.rows; row++) {
    for (let col = 0; col < cfg.cols; col++) {
      const has = present.has(`${col},${row}`);
      keys.push({ col, row, present: has });
      if (!has) missing.push({ col, row });
    }
  }
  return { used: present.size, total: cfg.total, missing, keys };
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------
function buildStatus() {
  const cfg = computeDeckConfig();
  const coverage = computeCoverage(cfg);
  const gif = frameSet ? {
    name: activeMeta.name || DEMO_NAME,
    demo: !!activeMeta.demo,
    width: frameSet.width,
    height: frameSet.height,
    frames: frameSet.frames.length,
    durationMs: frameSet.durationMs,
    bytes: frameSet.sourceBytes,
    tileSize: frameSet.panel.tileSize,
    fit: frameSet.options.fit,
    gaps: frameSet.options.gaps,
    speed: frameSet.options.speed,
  } : null;
  return {
    type: 'status',
    version: VERSION,
    phase,
    note: statusNote || '',
    error: lastError || '',
    progress: Math.max(0, Math.min(1, buildProgress)),
    paused: runtimePaused,
    canPause: !!(frameSet && frameSet.frames.length > 1 && phase === 'ready'),
    uploadBusy,
    upload: upload ? { name: upload.name, received: upload.received, size: upload.size } : null,
    options: { fit: state.options.fit, gaps: state.options.gaps, speed: state.options.speed },
    gif,
    coverage: {
      used: coverage.used,
      total: coverage.total,
      missing: coverage.missing,
      cols: cfg.cols,
      rows: cfg.rows,
      keys: coverage.keys,
      device: cfg.deviceId || '',
    },
  };
}

function getPiTargets() {
  if (piActionContexts.size) return [...piActionContexts];
  if (piAppearSeen) return [];
  return [...piRequestContexts];
}

function sendToPI(action, payload) {
  if (!ws || ws.closed) return;
  for (const context of getPiTargets()) {
    ws.send(JSON.stringify({
      event: 'sendToPropertyInspector',
      action: action || TILE_UUID,
      context,
      payload,
    }));
  }
}

function replyError(action, message) {
  sendToPI(action, { type: 'error', message });
}

function broadcastStatus() {
  if (!ws || ws.closed || !getPiTargets().length) return;
  sendToPI(TILE_UUID, buildStatus());
}

// ---------------------------------------------------------------------------
// Images and playback
// ---------------------------------------------------------------------------
function sendImage(context, dataUrl) {
  if (!ws || ws.closed || !context || !dataUrl) return;
  ws.send(JSON.stringify({
    event: 'setImage',
    context,
    payload: { image: dataUrl, target: 0 },
  }));
}

function loadSplashUrl(inst) {
  let file = null;
  if (inst && inst.row < 3 && inst.col < 5) file = path.join(SPLASH_DIR, `tile-${inst.col}-${inst.row}.png`);
  if (!file || !fs.existsSync(file)) file = FALLBACK_TILE;
  if (splashUrls.has(file)) return splashUrls.get(file);
  let url = '';
  try {
    url = 'data:image/png;base64,' + fs.readFileSync(file).toString('base64');
  } catch (err) {
    log('Could not read placeholder tile:', err.message);
  }
  splashUrls.set(file, url);
  return url;
}

function sendSplash(inst) {
  if (!inst || !inst.isKeypad) return;
  const url = loadSplashUrl(inst);
  if (url) sendImage(inst.context, url);
}

function paintContext(inst, frameIdx) {
  if (!inst || !inst.isKeypad || !frameSet) return false;
  const panel = frameSet.panel;
  if (inst.col < 0 || inst.col >= panel.cols || inst.row < 0 || inst.row >= panel.rows) return false;
  if (inst.tileSize !== panel.tileSize) return false;
  const frame = frameSet.frames[frameIdx];
  if (!frame) return false;
  const image = frame.tiles[inst.row * panel.cols + inst.col];
  if (!image) return false;
  sendImage(inst.context, image);
  return true;
}

function paintAll(frameIdx) {
  if (!frameSet) return;
  for (const inst of instances.values()) paintContext(inst, frameIdx);
}

function paintOrSplash(inst) {
  if (!paintContext(inst, currentFrameIndex)) sendSplash(inst);
}

function hasPlayableInstances() {
  if (!frameSet) return false;
  const panel = frameSet.panel;
  for (const inst of instances.values()) {
    if (!inst.isKeypad) continue;
    if (inst.tileSize === panel.tileSize && inst.col < panel.cols && inst.row < panel.rows) return true;
  }
  return false;
}

function panelMatchesConfig(panel, cfg) {
  return panel.cols === cfg.cols && panel.rows === cfg.rows && panel.tileSize === cfg.tileSize;
}

function stopTimer() {
  if (playTimer) {
    clearTimeout(playTimer);
    playTimer = null;
  }
}

function scheduleTick() {
  stopTimer();
  if (!frameSet || phase !== 'ready' || runtimePaused || frameSet.frames.length <= 1 || !hasPlayableInstances()) return;
  const wait = Math.max(4, frameDueAt - Date.now());
  playTimer = setTimeout(tick, wait);
}

function tick() {
  playTimer = null;
  if (!frameSet || phase !== 'ready' || runtimePaused || !hasPlayableInstances()) return;
  const now = Date.now();
  if (now + 1 >= frameDueAt) {
    currentFrameIndex = (currentFrameIndex + 1) % frameSet.frames.length;
    paintAll(currentFrameIndex);
    frameDueAt += frameSet.frames[currentFrameIndex].delayMs;
    if (frameDueAt <= now - 200) frameDueAt = now + frameSet.frames[currentFrameIndex].delayMs;
  }
  scheduleTick();
}

function startPlayback(paint) {
  stopTimer();
  if (!frameSet || phase !== 'ready' || runtimePaused || !hasPlayableInstances()) return;
  if (paint !== false) paintAll(currentFrameIndex);
  if (frameSet.frames.length <= 1) return;
  frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
  scheduleTick();
}

function retimeFrames(speed) {
  if (!frameSet) return;
  const s = normalizeOptions({ ...state.options, speed }).speed;
  let total = 0;
  for (const frame of frameSet.frames) {
    frame.delayMs = Math.max(LIMITS.minDelayMs, Math.round(frame.baseDelayMs / s));
    total += frame.delayMs;
  }
  frameSet.durationMs = total;
  frameSet.options.speed = s;
}

function togglePause() {
  if (!frameSet || phase !== 'ready' || frameSet.frames.length <= 1) return;
  runtimePaused = !runtimePaused;
  if (runtimePaused) {
    stopTimer();
  } else {
    frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
    startPlayback(true);
  }
  broadcastStatus();
}

// ---------------------------------------------------------------------------
// Building frames
// ---------------------------------------------------------------------------
function humanizeError(err) {
  if (err && err.name === 'GifError' && err.message) return err.message;
  if (err && err.code === 'ENOENT' && String(err.message).includes('demo.gif')) {
    return 'The bundled demo GIF is missing. Reinstall the plugin.';
  }
  if (err && /demo\.gif/.test(String(err.message))) {
    return 'The bundled demo GIF is missing. Reinstall the plugin.';
  }
  return 'Could not prepare this GIF. Try a smaller or simpler GIF.';
}

function resolveSource() {
  if (state.gifId) {
    const file = path.join(GIFS_DIR, `${state.gifId}.gif`);
    if (fs.existsSync(file)) {
      return {
        buffer: fs.readFileSync(file),
        meta: { demo: false, name: state.gifName || 'My GIF', gifId: state.gifId },
        note: '',
      };
    }
    return {
      buffer: fs.readFileSync(DEMO_FILE),
      meta: { demo: true, name: DEMO_NAME, gifId: '' },
      note: 'Your saved GIF file was missing, so the demo is showing. Choose a GIF again.',
    };
  }
  return {
    buffer: fs.readFileSync(DEMO_FILE),
    meta: { demo: true, name: DEMO_NAME, gifId: '' },
    note: '',
  };
}

function scheduleGeometryRebuild(delay) {
  if (phase === 'loading') {
    geometryRebuildPending = true;
    return;
  }
  if (geometryTimer) clearTimeout(geometryTimer);
  const wait = Math.max(0, Number(delay) || 0);
  geometryTimer = setTimeout(() => {
    geometryTimer = null;
    if (phase === 'loading') { geometryRebuildPending = true; return; }
    const cfg = computeDeckConfig();
    if (!frameSet || !panelMatchesConfig(frameSet.panel, cfg)) void rebuild('geometry');
  }, wait);
}

async function rebuild(reason) {
  if (!connected) return { ok: false, message: 'Not connected to Stream Controller.' };
  if (buildHandle) buildHandle.cancelled = true;
  const seq = ++buildSeq;
  const handle = { cancelled: false };
  buildHandle = handle;

  stopTimer();
  if (geometryTimer) { clearTimeout(geometryTimer); geometryTimer = null; }
  phase = 'loading';
  lastError = '';
  buildProgress = 0;
  lastProgressBroadcast = 0;
  statusNote = reason === 'upload' ? 'Preparing frames…' : 'Loading GIF…';
  broadcastStatus();

  try {
    const source = resolveSource();
    const cfg = computeDeckConfig();
    const result = await buildFrames(
      source.buffer,
      state.options,
      { cols: cfg.cols, rows: cfg.rows, tileSize: cfg.tileSize },
      {
        onProgress: (fraction) => {
          if (seq !== buildSeq) return;
          buildProgress = fraction;
          const now = Date.now();
          if (now - lastProgressBroadcast > 160 || fraction >= 1) {
            lastProgressBroadcast = now;
            broadcastStatus();
          }
        },
        isCancelled: () => handle.cancelled || seq !== buildSeq,
      }
    );
    if (seq !== buildSeq || handle.cancelled) {
      return { ok: false, cancelled: true, message: 'Cancelled' };
    }

    frameSet = result;
    activeMeta = source.meta;
    currentFrameIndex = 0;
    phase = 'ready';
    buildProgress = 1;
    lastError = '';
    statusNote = source.note || '';
    if (frameSet.options.speed !== state.options.speed) retimeFrames(state.options.speed);
    if (buildHandle === handle) buildHandle = null;

    const cfgNow = computeDeckConfig();
    if (!panelMatchesConfig(result.panel, cfgNow)) {
      geometryRebuildPending = true;
      for (const inst of instances.values()) sendSplash(inst);
    }
    if (geometryRebuildPending) {
      geometryRebuildPending = false;
      scheduleGeometryRebuild(0);
    } else if (!runtimePaused) {
      startPlayback(true);
    } else {
      paintAll(currentFrameIndex);
    }
    broadcastStatus();
    log(`Ready: ${activeMeta.name} (${result.width}x${result.height}, ${result.frames.length} frames, ` +
      `${result.panel.cols}x${result.panel.rows} keys at ${result.panel.tileSize}px, ` +
      `${Math.round(result.durationMs)} ms loop, ${formatBytes(result.cacheBytes)} cached)`);
    return { ok: true };
  } catch (err) {
    if (seq !== buildSeq || (err && err.cancelled)) {
      return { ok: false, cancelled: true, message: 'Cancelled' };
    }
    lastError = humanizeError(err);
    log('Could not prepare GIF:', err && err.stack ? err.stack : err);
    if (buildHandle === handle) buildHandle = null;
    if (frameSet) {
      phase = 'ready';
      statusNote = '';
      if (!runtimePaused) startPlayback(false);
      else paintAll(currentFrameIndex);
    } else {
      phase = 'error';
    }
    if (geometryRebuildPending && phase !== 'loading') {
      geometryRebuildPending = false;
      scheduleGeometryRebuild(0);
    }
    broadcastStatus();
    return { ok: false, message: lastError };
  }
}

// ---------------------------------------------------------------------------
// Persistent settings
// ---------------------------------------------------------------------------
function persistState() {
  state = normalizeStored(state);
  saveDiskState(state);
  if (ws && !ws.closed) {
    ws.send(JSON.stringify({ event: 'setGlobalSettings', context: PLUGIN_UUID, payload: state }));
  }
}

function onGlobalSettings(rawSettings) {
  const incoming = rawSettings && typeof rawSettings === 'object' ? rawSettings : null;
  const hasValid = !!(incoming && incoming.version === 1);
  if (!globalSettingsLoaded) {
    globalSettingsLoaded = true;
    if (hasValid) {
      const next = normalizeStored(incoming);
      if (!stateEquals(next, state)) {
        state = next;
        runtimePaused = false;
        saveDiskState(state);
        void rebuild('settings');
      }
    } else if (diskStateExisted) {
      // Restore the plugin's saved GIF into app-managed global settings.
      persistState();
    }
    return;
  }
  // Later broadcasts are normally echoes of our own setGlobalSettings calls.
  if (hasValid) {
    const next = normalizeStored(incoming);
    if (!stateEquals(next, state)) {
      state = next;
      runtimePaused = false;
      saveDiskState(state);
      void rebuild('external');
    }
  }
}

// ---------------------------------------------------------------------------
// Property Inspector requests
// ---------------------------------------------------------------------------
function handleSetOptions(msg, action) {
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the GIF to finish first.');
    return;
  }
  const payload = msg.payload || {};
  const opt = payload.options && typeof payload.options === 'object' ? payload.options : {};
  const prev = { ...state.options };
  const next = { ...prev };
  if ('fit' in opt) next.fit = opt.fit === 'fit' ? 'fit' : 'fill';
  if ('gaps' in opt) next.gaps = !!opt.gaps;
  if ('speed' in opt) {
    const sp = Number(opt.speed);
    next.speed = MAX_SPEEDS.includes(sp) ? sp : 1;
  }
  if (prev.fit === next.fit && prev.gaps === next.gaps && prev.speed === next.speed) {
    replyStatus(action);
    return;
  }
  state.options = normalizeOptions(next);
  persistState();
  const geometryChanged = prev.fit !== next.fit || prev.gaps !== next.gaps;
  const speedChanged = prev.speed !== next.speed;
  if (geometryChanged) {
    void rebuild('options');
  } else if (speedChanged) {
    retimeFrames(state.options.speed);
    if (frameSet && phase === 'ready') {
      if (!runtimePaused) startPlayback(true);
      else paintAll(currentFrameIndex);
    }
    broadcastStatus();
  }
}

async function handleUseDemo(msg, action) {
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the GIF to finish first.');
    return;
  }
  const finish = (ok, message) => {
    uploadBusy = false;
    sendToPI(action, { type: 'demoDone', ok, message: message || '' });
    broadcastStatus();
  };
  if (!state.gifId && phase !== 'error') {
    finish(true);
    return;
  }
  const previous = { ...state, options: { ...state.options } };
  uploadBusy = true;
  runtimePaused = false;
  state = { version: 1, gifId: '', gifName: DEMO_NAME, gifSize: 0, options: { ...state.options } };
  persistState();
  try {
    const result = await rebuild('demo');
    if (result.ok) {
      pruneGifs('');
      finish(true);
    } else if (result.cancelled) {
      finish(false, 'The demo switch was interrupted. Try again.');
    } else {
      state = previous;
      persistState();
      finish(false, result.message || 'Could not load the demo GIF.');
    }
  } catch (err) {
    state = previous;
    persistState();
    finish(false, 'Could not load the demo GIF.');
  } finally {
    uploadBusy = false;
  }
}

function replyStatus(action) {
  sendToPI(action, buildStatus());
}

function handleUploadStart(msg, action) {
  const p = msg.payload || {};
  const uploadId = typeof p.uploadId === 'string' ? p.uploadId.slice(0, 80) : '';
  if (uploadBusy) {
    replyError(action, 'Another GIF is still being prepared. Wait for it to finish.');
    return;
  }
  if (upload) {
    replyError(action, 'Another upload is already in progress.');
    return;
  }
  const size = Math.floor(Number(p.size));
  const name = cleanName(p.name);
  if (!uploadId) { replyError(action, 'The upload could not be started.'); return; }
  if (!Number.isFinite(size) || size <= 0) { replyError(action, 'The selected GIF is empty.'); return; }
  if (size > LIMITS.maxSourceBytes) {
    replyError(action, `This GIF is ${formatBytes(size)}. The maximum is 32 MB.`);
    return;
  }
  upload = {
    id: uploadId,
    name,
    size,
    received: 0,
    chunks: [],
    action: action || TILE_UUID,
    startedAt: Date.now(),
  };
  sendToPI(upload.action, { type: 'uploadReady', uploadId, size });
  broadcastStatus();
}

function abortUpload(message) {
  const job = upload;
  upload = null;
  if (job) sendToPI(job.action, { type: 'uploadDone', uploadId: job.id, ok: false, message });
  broadcastStatus();
}

function handleUploadChunk(msg, action) {
  const p = msg.payload || {};
  if (!upload || p.uploadId !== upload.id) {
    replyError(action, 'The upload expired. Choose the GIF again.');
    return;
  }
  if (typeof p.data !== 'string') { abortUpload('The upload data was not valid.'); return; }
  let chunk;
  try { chunk = Buffer.from(p.data, 'base64'); } catch (_) { chunk = Buffer.alloc(0); }
  if (!chunk.length) { abortUpload('The upload data was not valid.'); return; }
  if (chunk.length > UPLOAD_CHUNK_LIMIT) { abortUpload('The upload chunk was too large.'); return; }
  if (upload.received + chunk.length > upload.size) { abortUpload('The upload size did not match the file.'); return; }
  upload.chunks.push(chunk);
  upload.received += chunk.length;
  sendToPI(upload.action, {
    type: 'uploadAck',
    uploadId: upload.id,
    received: upload.received,
    size: upload.size,
  });
  const now = Date.now();
  if (now - lastUploadBroadcast > 200 || upload.received === upload.size) {
    lastUploadBroadcast = now;
    broadcastStatus();
  }
}

function handleUploadEnd(msg, action) {
  const p = msg.payload || {};
  if (!upload || p.uploadId !== upload.id) {
    replyError(action, 'The upload expired. Choose the GIF again.');
    return;
  }
  const job = upload;
  upload = null;
  uploadBusy = true;
  void (async () => {
    let outcome;
    try {
      outcome = await finishUpload(job);
    } catch (err) {
      log('Upload failed:', err && err.stack ? err.stack : String(err));
      outcome = { ok: false, message: 'Could not prepare this GIF.' };
    }
    // Clear the busy flag before the terminal reply so the status that follows
    // uploadDone already shows the panel unlocked.
    uploadBusy = false;
    sendToPI(job.action, {
      type: 'uploadDone',
      uploadId: job.id,
      ok: !!outcome.ok,
      message: outcome.ok ? '' : outcome.message || '',
    });
    if (outcome.ok) log(`Uploaded GIF: ${job.name} (${formatBytes(job.size)})`);
    broadcastStatus();
  })();
}

async function finishUpload(job) {
  const fail = (message) => ({ ok: false, message });
  if (job.received !== job.size) return fail('The upload was incomplete. Choose the GIF again.');
  const buffer = Buffer.concat(job.chunks);
  job.chunks = null;

  try {
    inspectGif(buffer);
  } catch (err) {
    return fail(humanizeError(err));
  }

  const gifId = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 24);
  const file = path.join(GIFS_DIR, `${gifId}.gif`);
  try {
    fs.mkdirSync(GIFS_DIR, { recursive: true });
    atomicWrite(file, buffer);
  } catch (err) {
    log('Could not save uploaded GIF:', err.message);
    return fail('The GIF could not be saved to disk.');
  }

  const previous = { ...state, options: { ...state.options } };
  state = {
    version: 1,
    gifId,
    gifName: job.name,
    gifSize: buffer.length,
    options: { ...state.options },
  };
  runtimePaused = false;
  persistState();

  const result = await rebuild('upload');
  if (result.ok) {
    pruneGifs(gifId);
    return { ok: true, message: '' };
  }
  const stillCurrent = state.gifId === gifId;
  if (stillCurrent) {
    state = previous;
    persistState();
  }
  try { if (state.gifId !== gifId && fs.existsSync(file)) fs.unlinkSync(file); } catch (_) { /* ignore */ }
  return fail(result.message || 'Could not prepare this GIF.');
}

function pruneGifs(activeId) {
  try {
    if (!fs.existsSync(GIFS_DIR)) return;
    const keep = activeId ? `${activeId}.gif` : '';
    for (const entry of fs.readdirSync(GIFS_DIR)) {
      if (entry === keep) continue;
      if (!/\.gif$/.test(entry) && !/\.tmp/.test(entry)) continue;
      try { fs.unlinkSync(path.join(GIFS_DIR, entry)); } catch (_) { /* ignore */ }
    }
  } catch (_) { /* ignore */ }
}

function handlePiMessage(msg) {
  if (typeof msg.context === 'string' && msg.context) {
    // Incoming sendToPlugin uses the PI's UUID. Keep it only as a fallback for
    // hosts that never send propertyInspectorDidAppear.
    piRequestContexts.add(msg.context);
    if (piRequestContexts.size > 40) piRequestContexts.delete(piRequestContexts.values().next().value);
  }
  const action = msg.action || TILE_UUID;
  const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
  switch (payload.type) {
    case 'getStatus':
      replyStatus(action);
      break;
    case 'setOptions':
      handleSetOptions(msg, action);
      break;
    case 'togglePause':
      togglePause();
      break;
    case 'useDemo':
      void handleUseDemo(msg, action);
      break;
    case 'uploadStart':
      handleUploadStart(msg, action);
      break;
    case 'uploadChunk':
      handleUploadChunk(msg, action);
      break;
    case 'uploadEnd':
      handleUploadEnd(msg, action);
      break;
    default:
      replyError(action, 'Unknown request.');
  }
}

function onPropertyInspectorDidAppear(msg) {
  if (msg.action && msg.action !== TILE_UUID) return;
  const context = typeof msg.context === 'string' ? msg.context : '';
  if (!context) return;
  piAppearSeen = true;
  piActionContexts.add(context);
  if (piActionContexts.size > 16) piActionContexts.delete(piActionContexts.values().next().value);
  // Push the current state right away: the PI's own first request may have been
  // sent before this event arrived, and its reply would use the wrong context.
  replyStatus(TILE_UUID);
}

function onPropertyInspectorDidDisappear(msg) {
  if (msg.action && msg.action !== TILE_UUID) return;
  const context = typeof msg.context === 'string' ? msg.context : '';
  const had = context ? piActionContexts.delete(context) : false;
  if (upload) {
    abortUpload('The settings panel closed before the upload finished. Choose the GIF again.');
    return;
  }
  if (had) broadcastStatus();
}

// ---------------------------------------------------------------------------
// Stream Controller events
// ---------------------------------------------------------------------------
function tileSizeFromPayload(payload) {
  const w = toNonNegativeInt(payload && payload.width, 0);
  const h = toNonNegativeInt(payload && payload.height, 0);
  let size = w > 0 ? w : h > 0 ? h : LIMITS.defaultTile;
  if (w > 0 && h > 0) size = Math.min(w, h);
  return Math.max(LIMITS.minTile, Math.min(LIMITS.maxTile, size));
}

function syncDeck(newInstance) {
  const cfg = computeDeckConfig();
  if (!frameSet) {
    if (newInstance) sendSplash(newInstance);
    return;
  }
  if (!panelMatchesConfig(frameSet.panel, cfg)) {
    if (newInstance) sendSplash(newInstance);
    scheduleGeometryRebuild(70);
    return;
  }
  if (phase !== 'ready') {
    if (newInstance) paintOrSplash(newInstance);
    return;
  }
  if (newInstance) paintOrSplash(newInstance);
  if (hasPlayableInstances()) {
    if (!runtimePaused && !playTimer) startPlayback(false);
    else if (runtimePaused) paintAll(currentFrameIndex);
  } else {
    stopTimer();
  }
}

function onWillAppear(msg) {
  if (msg.action && msg.action !== TILE_UUID) return;
  const payload = msg.payload || {};
  // Only real keypad keys are tracked. Info-screen widgets can report an
  // empty or "Information" controller; they must never receive an image.
  const rawController = payload.controller;
  if (rawController !== undefined && rawController !== null && rawController !== 'Keypad') return;
  const coords = payload.coordinates || {};
  const col = toNonNegativeInt(coords.column !== undefined ? coords.column : coords.col, -1);
  const row = toNonNegativeInt(coords.row, -1);
  if (col < 0 || row < 0) return;
  // Hard stop for the CN001 info column (col 5) and anything outside the 15-key grid.
  if (col > 4 || row > 2) return;
  if (!msg.context) return;
  const inst = {
    context: String(msg.context),
    device: String(msg.device || ''),
    col,
    row,
    tileSize: tileSizeFromPayload(payload),
    isKeypad: true,
  };
  instances.set(inst.context, inst);
  if (geometryTimer) { clearTimeout(geometryTimer); geometryTimer = null; }
  syncDeck(inst);
  broadcastStatus();
}

function onWillDisappear(msg) {
  if (!msg.context) return;
  if (!instances.delete(String(msg.context))) return;
  syncDeck(null);
  broadcastStatus();
}

function onMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }
  if (!msg || typeof msg !== 'object' || typeof msg.event !== 'string') return;

  switch (msg.event) {
    case 'willAppear':
      onWillAppear(msg);
      break;
    case 'willDisappear':
      onWillDisappear(msg);
      break;
    case 'keyUp':
      if (!msg.action || msg.action === TILE_UUID) togglePause();
      break;
    case 'keyDown':
      break;
    case 'didReceiveSettings':
      break;
    case 'didReceiveGlobalSettings':
      onGlobalSettings(msg.payload && msg.payload.settings);
      break;
    case 'deviceDidConnect':
      registerDevice(msg.device, msg.deviceInfo);
      break;
    case 'deviceDidDisconnect':
      break;
    case 'propertyInspectorDidAppear':
      onPropertyInspectorDidAppear(msg);
      break;
    case 'propertyInspectorDidDisappear':
      onPropertyInspectorDidDisappear(msg);
      break;
    case 'sendToPlugin':
      handlePiMessage(msg);
      break;
    case 'systemDidWakeUp':
      if (frameSet && phase === 'ready' && !runtimePaused) {
        frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
        scheduleTick();
      }
      break;
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Startup and shutdown
// ---------------------------------------------------------------------------
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  stopTimer();
  if (geometryTimer) clearTimeout(geometryTimer);
  if (buildHandle) buildHandle.cancelled = true;
  try { if (ws) ws.close(); } catch (_) { /* ignore */ }
  // Let pending socket writes flush briefly, then exit.
  setTimeout(() => process.exit(0), 30);
}

process.on('uncaughtException', (err) => log('Uncaught exception:', err));
process.on('unhandledRejection', (err) => log('Unhandled rejection:', err));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function start() {
  initLog();
  log(`Starting GIF Deck ${VERSION} (platform=${process.platform}, node=${process.version})`);
  if (!Number.isFinite(PORT) || PORT <= 0) {
    log('Missing or invalid -port argument.');
    process.exit(1);
    return;
  }
  try {
    fs.mkdirSync(GIFS_DIR, { recursive: true });
  } catch (err) {
    log('Could not create data folder:', err.message);
  }
  pruneGifs(state.gifId);

  ws = new WSClient(PORT, '127.0.0.1', {
    onOpen: () => {
      connected = true;
      ws.send(JSON.stringify({ event: REGISTER_EVENT, uuid: PLUGIN_UUID }));
      ws.send(JSON.stringify({ event: 'getGlobalSettings', context: PLUGIN_UUID }));
      log(`Connected on port ${PORT} as ${PLUGIN_UUID}; saved state: ${state.gifId ? state.gifName : DEMO_NAME}`);
      if (!startupStarted) {
        startupStarted = true;
        void rebuild('startup');
      }
    },
    onMessage,
    onError: (err) => log('WebSocket error:', err && err.message ? err.message : err),
    onClose: () => shutdown(),
  });
  ws.connect();

  const uploadGuard = setInterval(() => {
    if (upload && Date.now() - upload.startedAt > STALE_UPLOAD_MS) {
      abortUpload('The upload timed out. Choose the GIF again.');
    }
  }, 30000);
  if (uploadGuard.unref) uploadGuard.unref();
}

start();
