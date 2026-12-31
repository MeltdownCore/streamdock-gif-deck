'use strict';

/*
 * GIF Deck - Stream Controller / Stream Dock plugin backend.
 *
 * Runs on the Node.js 20 runtime built into Stream Controller. Bundled
 * dependencies: omggif (GIF decoding, MIT), pngjs (PNG images, MIT) and
 * jpeg-js (JPEG images, BSD-3-Clause). WebSocket, PNG encoding and file
 * storage use Node's standard library.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WSClient } = require('./ws-client');
const {
  LIMITS,
  GifError,
  normalizeOptions,
  normalizeDelay,
  inspectGif,
  formatBytes,
  buildFrames,
} = require('./gif-engine');
const { detectMediaFormat, inspectImage, buildStillFrames } = require('./image-engine');
const { PNG } = require('pngjs');
const { encodePngRgb } = require('./png');

const VERSION = '1.8.0';
const STATE_VERSION = 7;
const SUPPORTED_STATE_VERSIONS = Object.freeze([1, 2, 3, 4, 5, 6, 7]);
const TILE_UUID = 'com.freebuff.streamdock.gifdeck.tile';
const FALLBACK_PLUGIN_UUID = 'com.freebuff.streamdock.gifdeck';
const DEMO_NAME = 'Demo animation';
const MAX_SPEEDS = LIMITS.speeds;
const UPLOAD_CHUNK_LIMIT = 128 * 1024; // raw bytes per chunk (the PI sends 48 KB)
const STALE_UPLOAD_MS = 120000;
const MAX_SAVER_ITEMS = 200;
const SAVER_INTERVALS_SEC = Object.freeze([30, 60, 120, 300]);
const DEFAULT_SAVER_INTERVAL_SEC = 60;
const SAVER_IDLE_MINUTES = Object.freeze([1, 2, 3, 4, 5]);
const DEFAULT_SAVER_IDLE_MINUTES = 2;
const MAX_SAVER_SCREEN_OFF_MINUTES = 1440;
const DEFAULT_SAVER_SCREEN_OFF_MINUTES = 15;
const FADE_MS_CHOICES = Object.freeze([0, 250, 500, 1000, 2000]);
const DEFAULT_SAVER_FADE_MS = 500;
const DEFAULT_SAVER_WAKE_FADE_MS = 0;
const FADE_FRAME_MS = 35;
const FADE_MAX_STEPS = 24;
const SAVER_PRESSES_TO_STOP = 2;
const DOUBLE_PRESS_MS = 700;
const SIGNAL_DEDUPE_MS = 120;
const WAKE_GUARD_MS = 250;
const WAKE_PRESS_MAX_MS = 2000;
const TAKEOVER_TIMEOUT_MS = 1500;
const TAKEOVER_KICK_MS = 120;
const RESTORE_RETRY_MS = 700;
const RESTORE_MAX_ATTEMPTS = 3;
const SCREENSAVER_PROFILE_NAME = 'GIF Deck Screensaver';
const MEDIA_EXT = Object.freeze({ gif: 'gif', png: 'png', jpeg: 'jpg' });
const BACKUP_FORMAT = 'gifdeck-backup';
const BACKUP_VERSION = 1;
const BACKUP_MAGIC = Buffer.from('GFDBKUP1', 'ascii');
const BACKUP_HEADER_LIMIT = 1024 * 1024;
const MAX_BACKUP_BYTES = 256 * 1024 * 1024;
const BACKUP_CHUNK_SIZE = 48 * 1024;
const BACKUP_EXPORT_EXT = '.gifdeck-backup';

// Find the installed plugin folder at run time. A bundled script must not use
// the build machine path, because the plugin is copied to another folder.
function findPluginRoot() {
  if (process.env.GIFDECK_PLUGIN_ROOT) return path.resolve(process.env.GIFDECK_PLUGIN_ROOT);
  const script = process.argv[1] ? path.resolve(process.argv[1]) : '';
  if (script) {
    const dir = path.dirname(script);
    if (path.basename(dir).toLowerCase() === 'plugin') return path.dirname(dir);
    if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
    return path.dirname(dir);
  }
  return path.resolve('.');
}

const PLUGIN_ROOT = findPluginRoot();
const LOG_DIR = path.join(PLUGIN_ROOT, 'plugin', 'log');
const LOG_FILE = path.join(LOG_DIR, 'plugin.log');
const STATIC_DIR = path.join(PLUGIN_ROOT, 'static');
const DEMO_FILE = path.join(STATIC_DIR, 'demo.gif');
const SPLASH_DIR = path.join(STATIC_DIR, 'tiles');
const FALLBACK_TILE = path.join(STATIC_DIR, 'tile.png');
const PLUGIN_ICON_FILE = path.join(STATIC_DIR, 'key-icon.png');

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
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const RECOVERY_FILE = path.join(DATA_DIR, 'recovery.json');

function cleanName(name, fallback) {
  let s = String(name === undefined || name === null ? '' : name)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\\/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > 90) s = s.slice(0, 87) + '...';
  return s || fallback || 'My GIF';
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
    version: STATE_VERSION,
    gifId: '',
    gifName: DEMO_NAME,
    gifSize: 0,
    options: { fit: 'fill', gaps: true, speed: 1 },
    saver: {
      running: false,
      intervalSec: DEFAULT_SAVER_INTERVAL_SEC,
      autoStart: true,
      shuffle: false,
      idleMinutes: DEFAULT_SAVER_IDLE_MINUTES,
      screenOffMinutes: DEFAULT_SAVER_SCREEN_OFF_MINUTES,
      fadeMs: DEFAULT_SAVER_FADE_MS,
      wakeFadeMs: DEFAULT_SAVER_WAKE_FADE_MS,
      items: [],
    },
  };
}

function normalizeMediaItem(input) {
  if (!input || typeof input !== 'object') return null;
  const id = typeof input.id === 'string' && /^[a-f0-9]{8,64}$/.test(input.id) ? input.id : '';
  const format = ['gif', 'png', 'jpeg'].includes(input.format) ? input.format : '';
  if (!id || !format) return null;
  const kind = format === 'gif' ? 'gif' : 'image';
  const intIn = (value, min, max, fallback) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  const item = {
    id,
    name: cleanName(input.name, kind === 'gif' ? 'Animation' : 'Image'),
    kind,
    format,
    size: intIn(input.size, 0, LIMITS.maxSourceBytes, 0),
    width: intIn(input.width, 1, LIMITS.maxDimension, 1),
    height: intIn(input.height, 1, LIMITS.maxDimension, 1),
    frames: kind === 'gif' ? intIn(input.frames, 1, LIMITS.maxFrames, 1) : 1,
    durationMs: kind === 'gif' ? intIn(input.durationMs, 0, 3600000, 0) : 0,
  };
  const intervalOverride = Number(input.intervalSec);
  if (SAVER_INTERVALS_SEC.includes(intervalOverride)) item.intervalSec = intervalOverride;
  if (input.fit === 'fill' || input.fit === 'fit') item.fit = input.fit;
  return item;
}

function normalizeSaver(input) {
  const src = input && typeof input === 'object' ? input : {};
  const interval = Number(src.intervalSec);
  const intervalSec = SAVER_INTERVALS_SEC.includes(interval) ? interval : DEFAULT_SAVER_INTERVAL_SEC;
  const idle = Number(src.idleMinutes);
  const idleMinutes = SAVER_IDLE_MINUTES.includes(idle) ? idle : DEFAULT_SAVER_IDLE_MINUTES;
  const screenOff = src.screenOffMinutes === undefined ? DEFAULT_SAVER_SCREEN_OFF_MINUTES : Number(src.screenOffMinutes);
  const screenOffMinutes = Number.isInteger(screenOff) && screenOff >= 0 && screenOff <= MAX_SAVER_SCREEN_OFF_MINUTES
    ? screenOff
    : DEFAULT_SAVER_SCREEN_OFF_MINUTES;
  const fade = src.fadeMs === undefined ? DEFAULT_SAVER_FADE_MS : Number(src.fadeMs);
  const fadeMs = FADE_MS_CHOICES.includes(fade) ? fade : DEFAULT_SAVER_FADE_MS;
  const wakeFade = src.wakeFadeMs === undefined ? DEFAULT_SAVER_WAKE_FADE_MS : Number(src.wakeFadeMs);
  const wakeFadeMs = FADE_MS_CHOICES.includes(wakeFade) ? wakeFade : DEFAULT_SAVER_WAKE_FADE_MS;
  const autoStart = src.autoStart === undefined ? true : !!src.autoStart;
  const shuffle = !!src.shuffle;
  const items = [];
  const seen = new Set();
  if (Array.isArray(src.items)) {
    for (const raw of src.items) {
      const item = normalizeMediaItem(raw);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
      if (items.length >= MAX_SAVER_ITEMS) break;
    }
  }
  return { running: !!src.running && items.length > 0, intervalSec, autoStart, shuffle, idleMinutes, screenOffMinutes, fadeMs, wakeFadeMs, items };
}

function normalizeStored(input) {
  const out = freshState();
  if (!input || typeof input !== 'object') return out;
  const id = typeof input.gifId === 'string' && /^[a-f0-9]{8,64}$/.test(input.gifId) ? input.gifId : '';
  out.gifId = id;
  out.gifName = id ? cleanName(input.gifName) : DEMO_NAME;
  out.gifSize = id ? Math.max(0, Math.min(LIMITS.maxSourceBytes, Math.floor(Number(input.gifSize) || 0))) : 0;
  out.options = normalizeOptions(input.options);
  out.saver = normalizeSaver(input.saver);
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
    if (parsed && SUPPORTED_STATE_VERSIONS.includes(parsed.version)) {
      return { state: normalizeStored(parsed), migrated: parsed.version !== STATE_VERSION };
    }
  } catch (_) { /* no state yet */ }
  return null;
}

// ---------------------------------------------------------------------------
// Runtime state
// ---------------------------------------------------------------------------
let state = freshState();
let diskStateExisted = false;
let diskUpgraded = false;
const loadedDiskState = loadDiskState();
if (loadedDiskState) {
  state = loadedDiskState.state;
  diskStateExisted = true;
  diskUpgraded = loadedDiskState.migrated;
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
let screensaverActive = false;
let saverIndex = 0;
let saverTimer = null;
let saverDueAt = 0;
let displayOff = false;
let screenOffTimer = null;
let saverActivityAt = 0;
let saverRemainingMs = 0;
let fadeActive = false;
let fadeTiles = null;
let fadeBrightness = 0;
let wakeFadeToken = 0;
let wakeGuardUntil = 0;
let wakePressOpen = false;
let wakePressAt = 0;
let saverPresses = 0;
let saverPressResetTimer = null;
let lastSaverPressAt = 0;
let lastSaverSignalAt = 0;
let lastSaverSignalSource = '';
let takeoverState = 'off'; // off | pending | active | unavailable
let takeoverTimer = null;
let takeoverKickTimer = null;
let takeoverDevices = new Set();
let takeoverOldGone = false;
let takeoverOldContexts = new Set();
let restorePending = false;
let restoreDevices = new Set();
let restoreExpectedContexts = new Set();
let restoreAttempts = 0;
let restoreRetryTimer = null;
let saverBlocked = false;
let shuffleOrder = [];
let backupJob = null;
let backupLastBroadcast = 0;
let recoveryMarker = null;
let sceneRecovery = ''; // '' | pending | failed
let recoveryWatchTimer = null;
let recoveryRetryTimer = null;
let recoveryTargets = new Set();
let recoverySaverContexts = new Set();
let recoveryOldContexts = new Set();
let recoveryAttempts = 0;
const registeredDevices = new Set();
// The host keeps one screensaver registration per device, tied to one key
// context. When a profile switch makes the plugin register again with a
// screensaver key, the host sends unRegistrationScreenSaverEvent with the old
// context to the previous registrant, which is this plugin. Track the context
// we last registered so such stale notices are not treated as another plugin
// taking control.
const saverRegistration = new Map(); // device -> last registered key context
let lastActivityAt = Date.now();
let idleTimer = null;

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
const blackTileUrls = new Map();
let pluginIconUrl = null;
let pluginIconLoadLogged = false;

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
    kind: activeMeta.kind || 'gif',
    format: activeMeta.format || frameSet.format || 'gif',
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
  const saver = state.saver;
  const saverOn = screensaverActive && saver.items.length > 0;
  const currentSaver = saverOn && saver.items[saverIndex] ? saver.items[saverIndex] : null;
  return {
    type: 'status',
    version: VERSION,
    phase,
    note: statusNote || '',
    error: lastError || '',
    progress: Math.max(0, Math.min(1, buildProgress)),
    paused: runtimePaused,
    canPause: !!(frameSet && frameSet.frames.length > 1 && phase === 'ready' && !screensaverActive),
    uploadBusy,
    backupBusy: !!backupJob,
    backup: backupJob ? {
      kind: backupJob.kind,
      name: backupJob.name,
      sent: backupJob.kind === 'export' ? backupJob.sent : backupJob.received,
      size: backupJob.size,
    } : null,
    sceneRecovery,
    upload: upload ? {
      name: upload.name,
      received: upload.received,
      size: upload.size,
      target: upload.target,
    } : null,
    options: { fit: state.options.fit, gaps: state.options.gaps, speed: state.options.speed },
    gif,
    main: { name: state.gifName || DEMO_NAME, demo: !state.gifId },
    screensaver: {
      active: saverOn,
      running: !!saver.running,
      intervalSec: saver.intervalSec,
      autoStart: !!saver.autoStart,
      shuffle: !!saver.shuffle,
      autoStartBlocked: !!saverBlocked,
      idleMinutes: saver.idleMinutes,
      idleMinutesChoices: [...SAVER_IDLE_MINUTES],
      idleArmed: !screensaverActive && !!idleTimer,
      idleRemainingMs: !screensaverActive && saver.autoStart && idleTimer
        ? Math.max(0, lastActivityAt + idleTimeoutMs() - Date.now())
        : 0,
      pressCount: saverOn ? saverPresses : 0,
      pressesToStop: SAVER_PRESSES_TO_STOP,
      doublePressMs: DOUBLE_PRESS_MS,
      profileTakeover: !screensaverActive ? 'off' : takeoverState,
      fullDeckProfile: saverOn && (takeoverState === 'pending' || takeoverState === 'active'),
      items: saver.items.map((it) => {
        const out = {
          id: it.id,
          name: it.name,
          kind: it.kind,
          format: it.format,
          width: it.width,
          height: it.height,
          frames: it.frames,
          durationMs: it.durationMs,
          size: it.size,
        };
        if (it.intervalSec) out.intervalSec = it.intervalSec;
        if (it.fit) out.fit = it.fit;
        return out;
      }),
      index: saverOn ? saverIndex : -1,
      currentId: currentSaver ? currentSaver.id : '',
      nextChangeMs: saverOn && saverDueAt ? Math.max(0, saverDueAt - Date.now()) : 0,
      screenOffMinutes: saver.screenOffMinutes,
      maxScreenOffMinutes: MAX_SAVER_SCREEN_OFF_MINUTES,
      fadeMs: saver.fadeMs,
      wakeFadeMs: saver.wakeFadeMs,
      fadeChoices: [...FADE_MS_CHOICES],
      displayOff: saverOn && displayOff,
      screenOffInMs: saverOn && !displayOff && screenOffTimer
        ? Math.max(0, saverActivityAt + screenOffTimeoutMs() - Date.now())
        : 0,
      maxItems: MAX_SAVER_ITEMS,
      intervals: [...SAVER_INTERVALS_SEC],
    },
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

function rejectBackupBusy(action) {
  if (!backupJob) return false;
  replyError(action, 'Wait for the backup to finish first.');
  return true;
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

function blackImageUrl(tileSize) {
  const raw = Math.floor(Number(tileSize) || LIMITS.defaultTile);
  const size = Math.max(LIMITS.minTile, Math.min(LIMITS.maxTile, raw));
  if (blackTileUrls.has(size)) return blackTileUrls.get(size);
  const png = new PNG({ width: size, height: size });
  png.data.fill(0);
  for (let i = 3; i < png.data.length; i += 4) png.data[i] = 255;
  const url = 'data:image/png;base64,' + PNG.sync.write(png).toString('base64');
  blackTileUrls.set(size, url);
  return url;
}

function loadPluginIconUrl() {
  if (pluginIconUrl !== null) return pluginIconUrl;
  let url = '';
  try {
    url = 'data:image/png;base64,' + fs.readFileSync(PLUGIN_ICON_FILE).toString('base64');
  } catch (err) {
    if (!pluginIconLoadLogged) {
      pluginIconLoadLogged = true;
      log('Could not read the plugin key icon:', err.message);
    }
  }
  pluginIconUrl = url;
  return url;
}

// A partial deck has at least one required Full Deck GIF key. Those keys show
// the plugin icon instead of a cut piece of a GIF; a full 15-key deck shows
// the main GIF. In the screensaver, the trigger keys keep the icon while the
// bundled profile is requested and until it appears. The screensaver profile
// keys, and the fallback key when that profile is not installed, always show
// the user's own media and never the plugin icon.
function isRecoverySaverKey(inst) {
  return sceneRecovery === 'pending' && !!inst && inst.isKeypad && recoverySaverContexts.has(inst.context);
}

function showsTriggerIcon(inst) {
  if (!inst || !inst.isKeypad) return false;
  if (isRecoverySaverKey(inst)) return false;
  if (hasFullOwnCoverage()) return false;
  if (!screensaverActive) return true;
  if (takeoverState === 'pending') return takeoverOldContexts.has(inst.context);
  if (takeoverState === 'off') return !recoveryPreventsTakeover();
  return false;
}

function hasTriggerIconInstances() {
  for (const inst of instances.values()) {
    if (showsTriggerIcon(inst)) return true;
  }
  return false;
}

function sendSplash(inst) {
  if (!inst || !inst.isKeypad) return;
  if (displayOff) {
    sendImage(inst.context, blackImageUrl(inst.tileSize));
    return;
  }
  // Keys of the screensaver profile that is still on the deck during startup
  // recovery keep their existing image; never paint the icon or a placeholder
  // into the screensaver scene.
  if (isRecoverySaverKey(inst)) return;
  if (showsTriggerIcon(inst)) {
    const icon = loadPluginIconUrl();
    if (icon) {
      sendImage(inst.context, icon);
      return;
    }
    const fallback = loadSplashUrl(inst);
    if (fallback) sendImage(inst.context, fallback);
    return;
  }
  if (screensaverActive) {
    // The screensaver profile shows only user media; never demo artwork.
    sendImage(inst.context, blackImageUrl(inst.tileSize));
    return;
  }
  const url = loadSplashUrl(inst);
  if (url) sendImage(inst.context, url);
}

function paintContext(inst, frameIdx) {
  if (!inst || !inst.isKeypad) return false;
  if (displayOff) {
    sendImage(inst.context, blackImageUrl(inst.tileSize));
    return true;
  }
  if (isRecoverySaverKey(inst)) return false;
  if (showsTriggerIcon(inst)) {
    sendSplash(inst);
    return true;
  }
  if (!frameSet) return false;
  // While the screensaver is still preparing its first item, do not paint
  // the old main GIF (or demo artwork) on the screensaver profile keys.
  if (screensaverActive && (!activeMeta || !activeMeta.saver)) return false;
  const panel = frameSet.panel;
  if (inst.col < 0 || inst.col >= panel.cols || inst.row < 0 || inst.row >= panel.rows) return false;
  if (inst.tileSize !== panel.tileSize) return false;
  if (fadeActive && fadeTiles && fadeTiles.length) {
    const fading = fadeTiles[inst.row * panel.cols + inst.col];
    if (fading) {
      sendImage(inst.context, fading);
      return true;
    }
  }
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
    if (showsTriggerIcon(inst) || isRecoverySaverKey(inst)) continue;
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
  if (!frameSet || phase !== 'ready' || runtimePaused || displayOff || frameSet.frames.length <= 1 || !hasPlayableInstances()) return;
  const wait = Math.max(4, frameDueAt - Date.now());
  playTimer = setTimeout(tick, wait);
}

function tick() {
  playTimer = null;
  if (!frameSet || phase !== 'ready' || runtimePaused || displayOff || !hasPlayableInstances()) return;
  const now = Date.now();
  if (now + 1 >= frameDueAt) {
    currentFrameIndex = (currentFrameIndex + 1) % frameSet.frames.length;
    paintAll(currentFrameIndex);
    frameDueAt += frameSet.frames[currentFrameIndex].delayMs;
    if (frameDueAt <= now - 200) frameDueAt = now + frameSet.frames[currentFrameIndex].delayMs;
  }
  scheduleTick();
}

function startPlayback(paint, opts) {
  stopTimer();
  if (displayOff) {
    if (paint !== false && frameSet && phase === 'ready') paintAll(currentFrameIndex);
    return;
  }
  if (!frameSet || phase !== 'ready' || runtimePaused) return;
  if (!hasPlayableInstances()) {
    // Only the plugin-icon trigger keys are visible: paint the icon once and
    // do not run a frame timer for media that no key displays.
    if (paint !== false && hasTriggerIconInstances()) paintAll(currentFrameIndex);
    return;
  }
  if (paint !== false) paintAll(currentFrameIndex, opts);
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
  if (screensaverActive) return;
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
  return 'Could not prepare this GIF or image. Try a smaller or simpler file.';
}

// ---------------------------------------------------------------------------
// Fade out / fade in when a different GIF or image appears
// ---------------------------------------------------------------------------
// Each half of a fade is a short series of darkened copies of the current
// frame, painted to every key. The fade runs only during a rebuild: the old
// picture fades to black, the new picture is prepared, then it fades in from
// black. No fade runs while the screen is off or when the same item reloads.
function clearFadeState() {
  fadeActive = false;
  fadeTiles = null;
  fadeBrightness = 0;
}

function mediaIdentity(meta) {
  if (!meta) return '';
  if (meta.saver) return 'saver:' + (meta.mediaId || meta.gifId || meta.name || '');
  if (meta.gifId) return 'main:' + meta.gifId;
  return 'main:demo';
}

function fadeCurve(t) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}

function decodeFrameTilesForFade(set, frameIdx) {
  const frame = set && set.frames ? set.frames[frameIdx] : null;
  if (!frame || !Array.isArray(frame.tiles)) return null;
  const size = set.panel.tileSize;
  const raw = new Array(frame.tiles.length);
  for (let i = 0; i < frame.tiles.length; i++) {
    const url = frame.tiles[i];
    if (typeof url !== 'string') return null;
    const comma = url.indexOf(',');
    if (comma < 0) return null;
    const png = PNG.sync.read(Buffer.from(url.slice(comma + 1), 'base64'));
    if (png.width !== size || png.height !== size) return null;
    const rgb = new Uint8Array(size * size * 3);
    const data = png.data;
    for (let src = 0, dst = 0; src < data.length; src += 4) {
      rgb[dst++] = data[src];
      rgb[dst++] = data[src + 1];
      rgb[dst++] = data[src + 2];
    }
    raw[i] = rgb;
  }
  return raw;
}

function buildFadeTileUrls(rawTiles, size, brightness) {
  const urls = new Array(rawTiles.length);
  const level = Math.max(0, Math.min(1, brightness));
  if (level <= 0.001) {
    const black = blackImageUrl(size);
    urls.fill(black);
    return urls;
  }
  const lut = new Uint8Array(256);
  for (let v = 0; v < 256; v++) lut[v] = Math.round(v * level);
  const rgb = new Uint8Array(size * size * 3);
  for (let t = 0; t < rawTiles.length; t++) {
    const src = rawTiles[t];
    for (let i = 0; i < src.length; i++) rgb[i] = lut[src[i]];
    // Compression level 1 keeps the short fade steps fast; normal frames use 6.
    const png = encodePngRgb(size, size, rgb, 1);
    urls[t] = 'data:image/png;base64,' + png.toString('base64');
  }
  return urls;
}

function fadeStepCount(duration) {
  return Math.max(2, Math.min(FADE_MAX_STEPS, Math.round(duration / FADE_FRAME_MS)));
}

function fadeCancelled(seq, handle) {
  return seq !== buildSeq || (handle && handle.cancelled) || shuttingDown || displayOff;
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

function paintBlackForFade(count, size, frameIdx) {
  fadeActive = true;
  fadeBrightness = 0;
  fadeTiles = new Array(count).fill(blackImageUrl(size));
  paintAll(frameIdx);
}

async function fadeOutToBlack(seq, handle, startBrightness) {
  if (!frameSet || !hasPlayableInstances() || displayOff) return true;
  const size = frameSet.panel.tileSize;
  const count = frameSet.panel.tiles.length;
  const startLevel = Math.max(0, Math.min(1, Number(startBrightness) || 0));
  if (startLevel <= 0.001) {
    paintBlackForFade(count, size, currentFrameIndex);
    return true;
  }
  let raw = null;
  try {
    raw = decodeFrameTilesForFade(frameSet, currentFrameIndex);
  } catch (err) {
    log('Fade out skipped:', err && err.message ? err.message : err);
  }
  if (!raw) {
    paintBlackForFade(count, size, currentFrameIndex);
    return true;
  }
  const duration = Math.max(1, Math.round(state.saver.fadeMs / 2));
  const steps = fadeStepCount(duration);
  const startedAt = Date.now();
  fadeActive = true;
  for (let step = 1; step <= steps; step++) {
    const wait = startedAt + (duration * step) / steps - Date.now();
    if (wait > 0) await sleepMs(wait);
    if (fadeCancelled(seq, handle)) return false;
    const t = step / steps;
    fadeBrightness = startLevel * (1 - fadeCurve(t));
    try {
      fadeTiles = buildFadeTileUrls(raw, size, fadeBrightness);
    } catch (err) {
      log('Fade out skipped:', err && err.message ? err.message : err);
      paintBlackForFade(count, size, currentFrameIndex);
      return true;
    }
    paintAll(currentFrameIndex);
  }
  return true;
}

async function fadeInFromBlack(seq, handle, set, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (!set || !Array.isArray(set.frames) || !set.frames.length || displayOff) {
    return { ok: true, painted: false };
  }
  const frameIdx = Number.isInteger(opts.frameIdx) && opts.frameIdx >= 0 && opts.frameIdx < set.frames.length ? opts.frameIdx : 0;
  const durationOpt = Number(opts.durationMs);
  const duration = Math.max(1, Math.round(Number.isFinite(durationOpt) && durationOpt > 0 ? durationOpt : state.saver.fadeMs / 2));
  const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : () => fadeCancelled(seq, handle);
  const size = set.panel.tileSize;
  const count = set.panel.tiles.length;
  let raw = null;
  try {
    raw = decodeFrameTilesForFade(set, frameIdx);
  } catch (err) {
    log('Fade in skipped:', err && err.message ? err.message : err);
  }
  if (!raw) {
    clearFadeState();
    paintAll(frameIdx);
    return { ok: true, painted: true };
  }
  const steps = fadeStepCount(duration);
  const startedAt = Date.now();
  fadeActive = true;
  fadeBrightness = 0;
  fadeTiles = new Array(count).fill(blackImageUrl(size));
  for (let step = 1; step < steps; step++) {
    const wait = startedAt + (duration * step) / steps - Date.now();
    if (wait > 0) await sleepMs(wait);
    if (isCancelled()) return { ok: false, painted: false };
    fadeBrightness = fadeCurve(step / steps);
    try {
      fadeTiles = buildFadeTileUrls(raw, size, fadeBrightness);
    } catch (err) {
      log('Fade in skipped:', err && err.message ? err.message : err);
      clearFadeState();
      paintAll(frameIdx);
      return { ok: true, painted: true };
    }
    paintAll(frameIdx);
  }
  const wait = startedAt + duration - Date.now();
  if (wait > 0) await sleepMs(wait);
  if (isCancelled()) return { ok: false, painted: false };
  // Finish on the original, full-brightness tiles of the picture.
  clearFadeState();
  paintAll(frameIdx);
  return { ok: true, painted: true };
}

// Fade the current frozen frame in after a tap wakes a dark screensaver.
// This does not rebuild media and does not restart animation until the fade ends.
function startWakeFade() {
  if (!screensaverActive || displayOff || shuttingDown || runtimePaused) return false;
  if (!frameSet || phase !== 'ready' || !hasPlayableInstances()) return false;
  const duration = state.saver.wakeFadeMs;
  if (!(duration > 0)) return false;
  const set = frameSet;
  const frameIdx = currentFrameIndex >= 0 && currentFrameIndex < set.frames.length ? currentFrameIndex : 0;
  const seq = buildSeq;
  const token = wakeFadeToken; // wakeDisplayFromOff cancels any older fade and bumps the token
  const isCancelled = () => token !== wakeFadeToken || seq !== buildSeq || !screensaverActive || displayOff || shuttingDown;
  paintBlackForFade(set.panel.tiles.length, set.panel.tileSize, frameIdx);
  void (async () => {
    let result = { ok: true, painted: false };
    try {
      result = await fadeInFromBlack(seq, null, set, { frameIdx, durationMs: duration, isCancelled });
    } catch (err) {
      log('Wake fade skipped:', err && err.message ? err.message : err);
      if (!isCancelled()) {
        clearFadeState();
        paintAll(frameIdx);
        result = { ok: true, painted: true };
      }
    }
    if (isCancelled()) return;
    if (result && result.ok) startPlayback(false);
  })();
  return true;
}

function resolveMainSource() {
  if (state.gifId) {
    const file = path.join(GIFS_DIR, `${state.gifId}.gif`);
    if (fs.existsSync(file)) {
      return {
        buffer: fs.readFileSync(file),
        meta: { demo: false, name: state.gifName || 'My GIF', kind: 'gif', format: 'gif', gifId: state.gifId },
        note: '',
      };
    }
    return {
      buffer: fs.readFileSync(DEMO_FILE),
      meta: { demo: true, name: DEMO_NAME, kind: 'gif', format: 'gif', gifId: '' },
      note: 'Your saved GIF file was missing, so the demo is showing. Choose a GIF again.',
    };
  }
  return {
    buffer: fs.readFileSync(DEMO_FILE),
    meta: { demo: true, name: DEMO_NAME, kind: 'gif', format: 'gif', gifId: '' },
    note: '',
  };
}

// ---------------------------------------------------------------------------
// Screensaver playlist
// ---------------------------------------------------------------------------
function saverFile(item) {
  return path.join(MEDIA_DIR, `${item.id}.${MEDIA_EXT[item.format] || 'bin'}`);
}

function hasPlayableSaverItems() {
  return state.saver.items.some((item) => fs.existsSync(saverFile(item)));
}

function hasKeypadInstances() {
  for (const inst of instances.values()) if (inst.isKeypad) return true;
  return false;
}

function saverDeviceIds() {
  const ids = new Set();
  for (const inst of instances.values()) {
    if (inst.isKeypad && inst.device) ids.add(inst.device);
  }
  return [...ids];
}

function deckCoverage() {
  const cfg = computeDeckConfig();
  return computeCoverage(cfg);
}

function hasFullOwnCoverage() {
  const cov = deckCoverage();
  return cov.total > 0 && cov.used >= cov.total;
}

function isOurDeckMsg(msg) {
  if (!msg || !msg.device) return true;
  const device = String(msg.device);
  for (const inst of instances.values()) {
    if (inst.isKeypad && inst.device === device) return true;
  }
  return false;
}

function instanceContextForDevice(device) {
  for (const inst of instances.values()) {
    if (inst.isKeypad && inst.device === device) return inst.context;
  }
  return '';
}

function registerSaverDevice(device) {
  if (!device || saverBlocked || !ws || ws.closed || registeredDevices.has(device)) return;
  const context = instanceContextForDevice(device);
  if (!context) return;
  registeredDevices.add(device);
  saverRegistration.set(device, context);
  ws.send(JSON.stringify({ event: 'registrationScreenSaverEvent', device, context }));
}

function registerSaverDevicesForActive() {
  if (!screensaverActive) return;
  // A full 15-key deck plays on its own tiles without host screen saver events.
  if (takeoverState === 'off' && hasFullOwnCoverage()) return;
  for (const device of saverDeviceIds()) registerSaverDevice(device);
}

function takeoverTimeoutMs() {
  // Test hook: lets the self-test exercise a missing profile quickly.
  const override = Number(process.env.GIFDECK_TEST_TAKEOVER_MS);
  if (Number.isFinite(override) && override >= 50) return Math.floor(override);
  return TAKEOVER_TIMEOUT_MS;
}

function clearTakeoverTimer() {
  if (takeoverTimer) { clearTimeout(takeoverTimer); takeoverTimer = null; }
}

function clearTakeoverKick() {
  if (takeoverKickTimer) { clearTimeout(takeoverKickTimer); takeoverKickTimer = null; }
}

function clearTakeoverState() {
  clearTakeoverTimer();
  clearTakeoverKick();
  takeoverState = 'off';
  takeoverDevices = new Set();
  takeoverOldGone = false;
  takeoverOldContexts = new Set();
}

function resetSaverPressState() {
  saverPresses = 0;
  lastSaverPressAt = 0;
  lastSaverSignalAt = 0;
  lastSaverSignalSource = '';
  wakePressOpen = false;
  wakePressAt = 0;
  if (saverPressResetTimer) { clearTimeout(saverPressResetTimer); saverPressResetTimer = null; }
}

function readRecoveryMarker() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RECOVERY_FILE, 'utf8'));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.devices)) return null;
    const devices = parsed.devices.map(String).filter(Boolean);
    if (!devices.length) return null;
    return {
      version: 1,
      at: Number(parsed.at) || Date.now(),
      devices,
      contexts: Array.isArray(parsed.contexts) ? parsed.contexts.map(String).filter(Boolean) : [],
      oldContexts: Array.isArray(parsed.oldContexts) ? parsed.oldContexts.map(String).filter(Boolean) : [],
    };
  } catch (_) { return null; }
}

function writeRecoveryMarker(devices, contexts, oldContexts) {
  try {
    const list = [...new Set(devices)].filter(Boolean);
    if (!list.length) return;
    const marker = {
      version: 1,
      at: Date.now(),
      devices: list,
      contexts: [...new Set(contexts)].filter(Boolean),
      oldContexts: [...new Set(oldContexts)].filter(Boolean),
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    atomicWrite(RECOVERY_FILE, JSON.stringify(marker, null, 2));
    recoveryMarker = marker;
  } catch (err) {
    log('Could not write scene recovery marker:', err.message);
  }
}

function clearRecoveryMarker(reason) {
  const had = !!recoveryMarker || fs.existsSync(RECOVERY_FILE);
  recoveryMarker = null;
  try { fs.unlinkSync(RECOVERY_FILE); } catch (_) { /* ignore */ }
  if (had && reason) log(`Scene recovery marker cleared (${reason})`);
}

function recoveryTestMs() {
  const override = Number(process.env.GIFDECK_TEST_RECOVERY_MS);
  if (Number.isFinite(override) && override >= 50) return Math.floor(override);
  return 0;
}
function recoveryCheckMs() { return recoveryTestMs() || 8000; }
function recoveryRetryMs() { return recoveryTestMs() || RESTORE_RETRY_MS; }
function recoveryBlocking() { return sceneRecovery === 'pending'; }
function recoveryPreventsTakeover() { return sceneRecovery === 'pending' || sceneRecovery === 'failed'; }

function clearRecoveryTimers() {
  if (recoveryWatchTimer) { clearTimeout(recoveryWatchTimer); recoveryWatchTimer = null; }
  if (recoveryRetryTimer) { clearTimeout(recoveryRetryTimer); recoveryRetryTimer = null; }
}

function createStartupRecovery(marker) {
  recoveryOldContexts = new Set(marker.oldContexts);
  recoverySaverContexts = new Set(marker.contexts);
  recoveryTargets = new Set(marker.devices.length ? marker.devices : devices.keys());
  recoveryAttempts = 0;
  sceneRecovery = 'pending';
  log(`Scene recovery pending: checking the scene after an unclean exit (${[...recoveryTargets].join(', ')})`);
}

function startStartupRecoveryWatch() {
  clearTimeout(recoveryWatchTimer);
  recoveryWatchTimer = setTimeout(() => {
    recoveryWatchTimer = null;
    if (sceneRecovery !== 'pending' || recoveryAttempts > 0) return;
    log('Scene recovery saw no deck keys at startup; keeping the marker and skipping scene changes');
    finishStartupRecovery('failed');
  }, recoveryCheckMs());
}

function recoveryLooksRestored(context) {
  if (recoveryOldContexts.size) return recoveryOldContexts.has(context);
  return recoverySaverContexts.size > 0 && !recoverySaverContexts.has(context);
}

function updateTakeoverMarkerFromInstances() {
  if (!takeoverDevices.size) return;
  if (takeoverState !== 'pending' && takeoverState !== 'active' && takeoverState !== 'unavailable') return;
  const contexts = [...instances.keys()].filter((ctx) => !takeoverOldContexts.has(ctx));
  if (!contexts.length) return;
  const same = !!recoveryMarker && contexts.length === recoveryMarker.contexts.length &&
    contexts.every((ctx) => recoveryMarker.contexts.includes(ctx));
  if (!same) writeRecoveryMarker([...takeoverDevices], contexts, [...takeoverOldContexts]);
}

function sendStartupRestoreAttempt() {
  if (sceneRecovery !== 'pending') return;
  recoveryAttempts += 1;
  for (const device of recoveryTargets) sendProfileSwitch(device, '');
  log(`Scene recovery restore requested for ${[...recoveryTargets].join(', ')} (attempt ${recoveryAttempts}/${RESTORE_MAX_ATTEMPTS})`);
  if (recoveryRetryTimer) { clearTimeout(recoveryRetryTimer); recoveryRetryTimer = null; }
  recoveryRetryTimer = setTimeout(() => {
    recoveryRetryTimer = null;
    if (sceneRecovery !== 'pending') return;
    if (recoveryAttempts < RESTORE_MAX_ATTEMPTS) {
      sendStartupRestoreAttempt();
      return;
    }
    recoveryRetryTimer = setTimeout(() => {
      recoveryRetryTimer = null;
      if (sceneRecovery !== 'pending') return;
      finishStartupRecovery('failed');
    }, recoveryRetryMs());
  }, recoveryRetryMs());
}

function beginStartupRestore(reason) {
  if (sceneRecovery !== 'pending') return;
  if (recoveryWatchTimer) { clearTimeout(recoveryWatchTimer); recoveryWatchTimer = null; }
  if (!recoverySaverContexts.size) {
    recoverySaverContexts = new Set([...instances.keys()].filter((ctx) => !recoveryOldContexts.has(ctx)));
  }
  if (!recoveryTargets.size) {
    const ids = saverDeviceIds();
    recoveryTargets = new Set(ids.length ? ids : [...devices.keys()]);
  }
  if (!recoveryTargets.size) {
    finishStartupRecovery('failed');
    return;
  }
  log(`Scene recovery: restoring the previous scene (${reason || 'screensaver scene keys'})`);
  sendStartupRestoreAttempt();
}

function resumeSaverAfterRecovery() {
  if (shuttingDown || screensaverActive) return;
  if (!state.saver.running) {
    refreshIdleTimer('scene-recovery');
    broadcastStatus();
    return;
  }
  const first = pickStartSaverIndex();
  if (first < 0) {
    state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
    persistState();
    refreshIdleTimer('scene-recovery');
    broadcastStatus();
    return;
  }
  screensaverActive = true;
  saverIndex = first;
  runtimePaused = false;
  resetSaverPressState();
  clearTakeoverState();
  clearRestoreState();
  resetScreenOffState();
  saverActivityAt = Date.now();
  stopIdleTimer();
  refreshScreenOffTimer();
  log('Screensaver resumed after scene recovery');
  scheduleTakeoverCheck();
  void rebuild('screensaver-resume');
}

function finishStartupRecovery(outcome) {
  clearRecoveryTimers();
  if (outcome === 'failed') {
    sceneRecovery = 'failed';
    log('Scene recovery failed: the previous scene was not restored automatically; retry on the next start');
    broadcastStatus();
    resumeSaverAfterRecovery();
    return;
  }
  sceneRecovery = '';
  clearRecoveryMarker(outcome === 'stale' ? 'user scene already active' : 'previous scene restored');
  log(outcome === 'stale' ? 'Scene recovery: user scene is active; no switch needed' : 'Scene recovery: previous scene restored');
  resumeSaverAfterRecovery();
  broadcastStatus();
}

function sendProfileSwitch(device, profile) {
  if (!ws || ws.closed || !device) return false;
  ws.send(JSON.stringify({
    event: 'switchToProfile',
    context: PLUGIN_UUID,
    device,
    payload: { profile: profile || '' },
  }));
  return true;
}

// When not all 15 keys run Full Deck GIF, ask the host to switch to the
// bundled 15-key GIF Deck Screensaver profile. The host remembers the user's
// profile, so no action is deleted. An empty profile name restores it.
function requestDeckTakeover() {
  clearTakeoverKick();
  if (recoveryPreventsTakeover()) return false;
  if (!screensaverActive || takeoverState !== 'off') return false;
  if (!ws || ws.closed) return false;
  if (hasFullOwnCoverage()) return false;
  const devices = [];
  for (const device of saverDeviceIds()) {
    if (instanceContextForDevice(device)) devices.push(device);
  }
  if (!devices.length) return false;
  const before = new Set(instances.keys());
  // Write the marker before the switch request so a crash right after the
  // host applies it still leaves the next start a way to restore the scene.
  writeRecoveryMarker(devices, [], [...before]);
  let sent = 0;
  for (const device of devices) {
    if (sendProfileSwitch(device, SCREENSAVER_PROFILE_NAME)) sent++;
  }
  if (!sent) {
    clearRecoveryMarker('profile switch was not sent');
    return false;
  }
  takeoverState = 'pending';
  takeoverDevices = new Set(devices);
  takeoverOldGone = false;
  takeoverOldContexts = before;
  clearTakeoverTimer();
  takeoverTimer = setTimeout(() => {
    takeoverTimer = null;
    if (!screensaverActive || takeoverState !== 'pending') return;
    takeoverState = 'unavailable';
    clearRecoveryMarker('profile switch was not applied');
    log(`Screensaver profile was not applied (${SCREENSAVER_PROFILE_NAME}); the saver covers GIF Deck keys only`);
    resumeMediaAfterTakeoverChange();
    broadcastStatus();
  }, takeoverTimeoutMs());
  log(`Screensaver profile switch requested (${SCREENSAVER_PROFILE_NAME}) for ${devices.join(', ')}`);
  return true;
}

// Wait for a burst of willAppear events to settle before deciding whether a
// profile switch is needed. A 15-key profile already on screen is not switched.
function resumeMediaAfterTakeoverChange() {
  if (!screensaverActive || displayOff || !frameSet || phase !== 'ready') return;
  if (!hasPlayableInstances()) return;
  startPlayback(true);
  if (!saverTimer) scheduleSaverTick();
}

function scheduleTakeoverCheck() {
  if (recoveryPreventsTakeover()) return;
  if (!screensaverActive || takeoverState !== 'off') return;
  if (hasFullOwnCoverage()) return;
  clearTakeoverKick();
  takeoverKickTimer = setTimeout(() => {
    takeoverKickTimer = null;
    if (!screensaverActive || takeoverState !== 'off') return;
    // Wait for the first screensaver item so the profile appears with the
    // user's picture, not with a black or placeholder key.
    if (phase !== 'ready') return;
    if (hasFullOwnCoverage()) return;
    if (!requestDeckTakeover()) resumeMediaAfterTakeoverChange();
  }, TAKEOVER_KICK_MS);
}

function markDeckTakeoverActive(reason) {
  if (!screensaverActive || (takeoverState !== 'pending' && takeoverState !== 'unavailable')) return;
  clearTakeoverTimer();
  takeoverState = 'active';
  takeoverOldGone = false;
  // Keep takeoverOldContexts: endSaverDisplay() uses them to confirm the restore.
  updateTakeoverMarkerFromInstances();
  for (const device of takeoverDevices) registeredDevices.delete(device);
  log(`Screensaver profile is active (${reason || 'host switched'})`);
  registerSaverDevicesForActive();
  broadcastStatus();
}

function clearRestoreRetry() {
  if (restoreRetryTimer) { clearTimeout(restoreRetryTimer); restoreRetryTimer = null; }
}

function clearRestoreState() {
  clearRestoreRetry();
  restorePending = false;
  restoreDevices = new Set();
  restoreExpectedContexts = new Set();
  restoreAttempts = 0;
}

function confirmRestore(reason) {
  if (!restorePending) return;
  log(`Screensaver profile restored (${reason || 'user keys returned'})`);
  clearRecoveryMarker('previous scene restored');
  clearRestoreState();
}

// Ask the host to restore the user profile. Resend a few times until the
// user's keys return, in case the first restore message is lost or ignored.
function sendRestoreAttempt() {
  if (!restorePending) return;
  restoreAttempts += 1;
  for (const device of restoreDevices) sendProfileSwitch(device, '');
  log(`Screensaver profile restore requested for ${[...restoreDevices].join(', ')} (attempt ${restoreAttempts}/${RESTORE_MAX_ATTEMPTS})`);
  clearRestoreRetry();
  restoreRetryTimer = setTimeout(() => {
    restoreRetryTimer = null;
    if (!restorePending) return;
    if (restoreAttempts < RESTORE_MAX_ATTEMPTS) {
      sendRestoreAttempt();
      return;
    }
    restoreRetryTimer = setTimeout(() => {
      restoreRetryTimer = null;
      if (!restorePending) return;
      log('Screensaver profile restore was not confirmed; clear the pending restore');
      clearRestoreState();
    }, RESTORE_RETRY_MS);
  }, RESTORE_RETRY_MS);
}

function beginRestore() {
  if (takeoverState !== 'pending' && takeoverState !== 'active') return false;
  if (!takeoverDevices.size) return false;
  clearRestoreRetry();
  restorePending = true;
  restoreDevices = new Set(takeoverDevices);
  restoreExpectedContexts = new Set(takeoverOldContexts);
  restoreAttempts = 0;
  sendRestoreAttempt();
  return true;
}

function endSaverDisplay() {
  const wasActive = screensaverActive;
  const wasDark = displayOff;
  wakeFadeToken += 1;
  screensaverActive = false;
  resetScreenOffState();
  resetSaverPressState();
  if (wasActive) {
    beginRestore();
    registeredDevices.clear();
  }
  clearTakeoverState();
  shuffleOrder = [];
  // The deck is already black when a dark screensaver stops. Keep that visual
  // starting point so the next rebuild fades the new picture in from black,
  // instead of painting the old saver frame at full brightness first.
  if (wasDark && frameSet) {
    fadeActive = true;
    fadeBrightness = 0;
    fadeTiles = new Array(frameSet.panel.tiles.length).fill(blackImageUrl(frameSet.panel.tileSize));
  }
}

function firstAvailableSaverIndex(start) {
  const items = state.saver.items;
  if (!items.length) return -1;
  const from = ((Math.floor(Number(start) || 0) % items.length) + items.length) % items.length;
  for (let step = 0; step < items.length; step++) {
    const idx = (from + step) % items.length;
    if (fs.existsSync(saverFile(items[idx]))) return idx;
  }
  return -1;
}

function pruneMedia() {
  try {
    if (!fs.existsSync(MEDIA_DIR)) return;
    const keep = new Set(state.saver.items.map((item) => `${item.id}.${MEDIA_EXT[item.format] || 'bin'}`));
    for (const entry of fs.readdirSync(MEDIA_DIR)) {
      if (keep.has(entry)) continue;
      if (!/\.(gif|png|jpg)(\.tmp[^/]*)?$/i.test(entry)) continue;
      try { fs.unlinkSync(path.join(MEDIA_DIR, entry)); } catch (_) { /* ignore */ }
    }
  } catch (_) { /* ignore */ }
}

function pickSaverSource(startIndex) {
  const items = state.saver.items;
  if (!items.length) return null;
  const from = ((Math.floor(Number(startIndex) || 0) % items.length) + items.length) % items.length;
  for (let step = 0; step < items.length; step++) {
    const idx = (from + step) % items.length;
    const item = items[idx];
    let buffer;
    try {
      if (!fs.existsSync(saverFile(item))) continue;
      buffer = fs.readFileSync(saverFile(item));
    } catch (_) { continue; }
    const fmt = detectMediaFormat(buffer);
    if (!fmt) continue;
    return {
      buffer,
      meta: {
        demo: false,
        saver: true,
        name: item.name,
        kind: fmt === 'gif' ? 'gif' : 'image',
        format: fmt,
        gifId: item.id,
        mediaId: item.id,
      },
      itemIndex: idx,
      note: '',
    };
  }
  return null;
}

/** Validate a playlist upload and return the metadata stored in state. */
function inspectPlaylistMedia(buffer) {
  const format = detectMediaFormat(buffer);
  if (!format) throw new GifError('not_media', 'This file is not a GIF, PNG, or JPEG image.');
  if (format === 'gif') {
    const info = inspectGif(buffer);
    let durationMs = 0;
    try {
      for (let i = 0; i < info.frameCount; i++) durationMs += normalizeDelay(info.reader.frameInfo(i).delay);
    } catch (_) {
      throw new GifError('corrupt', 'This GIF is damaged or uses a format the plugin cannot read.');
    }
    return {
      kind: 'gif', format: 'gif', width: info.width, height: info.height,
      frames: info.frameCount, durationMs: Math.round(durationMs), size: buffer.length,
    };
  }
  const image = inspectImage(buffer);
  return {
    kind: 'image', format: image.format, width: image.width, height: image.height,
    frames: 1, durationMs: 0, size: buffer.length,
  };
}

async function buildMediaFrames(buffer, options, layout, hooks, buildOptions) {
  const format = detectMediaFormat(buffer);
  if (format === 'gif') return buildFrames(buffer, options, layout, hooks, buildOptions);
  if (format === 'png' || format === 'jpeg') {
    const image = inspectImage(buffer);
    const result = buildStillFrames(image, options, layout, buildOptions);
    result.sourceBytes = buffer.length;
    if (hooks && hooks.onProgress) hooks.onProgress(1);
    return result;
  }
  throw new GifError('not_media', 'This file is not a GIF, PNG, or JPEG image.');
}

function currentSaverItem() {
  if (!screensaverActive) return null;
  return state.saver.items[saverIndex] || null;
}

function saverIntervalMs(item) {
  // Test hooks: lets the self-test exercise the minute loop and per-item times quickly.
  if (item && item.intervalSec) {
    const itemOverride = Number(process.env.GIFDECK_TEST_SAVER_ITEM_MS);
    if (Number.isFinite(itemOverride) && itemOverride >= 100) return Math.floor(itemOverride);
    return item.intervalSec * 1000;
  }
  const override = Number(process.env.GIFDECK_TEST_SAVER_MS);
  if (Number.isFinite(override) && override >= 200) return Math.floor(override);
  return state.saver.intervalSec * 1000;
}

function randomIndex(n) {
  if (n <= 1) return 0;
  try { return crypto.randomInt(n); } catch (_) { return Math.floor(Math.random() * n); }
}

function validSaverIndexes(exclude) {
  const out = [];
  for (let i = 0; i < state.saver.items.length; i++) {
    if (i === exclude) continue;
    if (fs.existsSync(saverFile(state.saver.items[i]))) out.push(i);
  }
  return out;
}

function shuffledValues(values) {
  const out = [...values];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function resetShuffleQueue(currentIndex) {
  shuffleOrder = state.saver.shuffle ? shuffledValues(validSaverIndexes(currentIndex)) : [];
}

function pickStartSaverIndex() {
  const valid = validSaverIndexes(-1);
  if (!valid.length) return -1;
  if (!state.saver.shuffle) {
    shuffleOrder = [];
    return valid[0];
  }
  const idx = valid[randomIndex(valid.length)];
  resetShuffleQueue(idx);
  return idx;
}

function nextShuffleIndex() {
  while (shuffleOrder.length) {
    const idx = shuffleOrder.shift();
    if (idx >= 0 && idx < state.saver.items.length && fs.existsSync(saverFile(state.saver.items[idx]))) return idx;
  }
  const valid = shuffledValues(validSaverIndexes(saverIndex));
  if (!valid.length) return saverIndex;
  const idx = valid.shift();
  shuffleOrder = valid;
  return idx;
}

function stopSaverTimer() {
  if (saverTimer) {
    clearTimeout(saverTimer);
    saverTimer = null;
  }
}

// ---------------------------------------------------------------------------
// Screen off while the screensaver runs
// ---------------------------------------------------------------------------
// Stream Controller gives plugins no event or API that turns off the deck
// backlight or wakes it. A plugin cannot send the device sleep command. So
// "screen off" paints every key black and stops GIF and playlist painting
// until a deck key is tapped again. The tap only wakes the screen; it does
// not count as a stop press.
function screenOffTestOverrideMs() {
  const override = Number(process.env.GIFDECK_TEST_SCREEN_OFF_MS);
  if (Number.isFinite(override) && override >= 50) return Math.floor(override);
  return 0;
}

function screenOffTimeoutMs() {
  if (!state.saver.screenOffMinutes) return 0;
  return screenOffTestOverrideMs() || state.saver.screenOffMinutes * 60000;
}

function stopScreenOffTimer() {
  if (screenOffTimer) {
    clearTimeout(screenOffTimer);
    screenOffTimer = null;
  }
}

function resetScreenOffState() {
  stopScreenOffTimer();
  displayOff = false;
  saverActivityAt = 0;
  saverRemainingMs = 0;
  wakeGuardUntil = 0;
  wakePressOpen = false;
  wakePressAt = 0;
}

function refreshScreenOffTimer() {
  stopScreenOffTimer();
  if (!screensaverActive || displayOff || shuttingDown) return;
  const timeout = screenOffTimeoutMs();
  if (!timeout) return;
  if (!saverActivityAt) saverActivityAt = Date.now();
  const wait = Math.max(0, saverActivityAt + timeout - Date.now());
  screenOffTimer = setTimeout(screenOffTick, wait + 5);
}

function screenOffTick() {
  screenOffTimer = null;
  if (!screensaverActive || shuttingDown) return;
  const timeout = screenOffTimeoutMs();
  if (!timeout) return;
  if (Date.now() + 2 < saverActivityAt + timeout) {
    refreshScreenOffTimer();
    return;
  }
  if (displayOff) return;
  if (phase !== 'ready' || !hasPlayableInstances()) {
    screenOffTimer = setTimeout(screenOffTick, 250);
    return;
  }
  enterDisplayOff('timer');
}

function enterDisplayOff(reason) {
  if (!screensaverActive || displayOff || phase !== 'ready' || !hasPlayableInstances()) return false;
  stopScreenOffTimer();
  displayOff = true;
  const now = Date.now();
  saverRemainingMs = saverDueAt ? Math.max(0, saverDueAt - now) : saverIntervalMs(currentSaverItem());
  stopTimer();
  stopSaverTimer();
  resetSaverPressState();
  wakeFadeToken += 1;
  clearFadeState();
  paintAll(currentFrameIndex);
  log(`Screensaver screen off (${reason || 'timer'}); tap any deck key to wake`);
  broadcastStatus();
  return true;
}

function wakeDisplayFromOff(reason) {
  if (!displayOff) return false;
  displayOff = false;
  const now = Date.now();
  saverActivityAt = now;
  resetSaverPressState();
  lastSaverSignalAt = now;
  lastSaverSignalSource = reason || 'wake';
  wakeGuardUntil = now + WAKE_GUARD_MS;
  wakePressOpen = reason === 'keyDown' || reason === 'keyDownCord';
  wakePressAt = now;
  wakeFadeToken += 1;
  clearFadeState();
  let fading = false;
  if (screensaverActive && phase === 'ready' && hasPlayableInstances() && frameSet) {
    // The fade-in setting is for a deck tap. Changing screen-off to Never wakes at once.
    if (!runtimePaused && reason !== 'settings') fading = startWakeFade();
    if (!fading) {
      if (!runtimePaused) startPlayback(true);
      else paintAll(currentFrameIndex);
    }
    saverDueAt = Date.now() + (saverRemainingMs > 0 ? saverRemainingMs : saverIntervalMs(currentSaverItem()));
    saverRemainingMs = 0;
    scheduleSaverTick();
  }
  refreshScreenOffTimer();
  log(`Screensaver screen on (${reason || 'tap'})${fading ? `, fading in ${state.saver.wakeFadeMs} ms` : ''}`);
  broadcastStatus();
  return true;
}

// ---------------------------------------------------------------------------
// Idle auto-start
// ---------------------------------------------------------------------------
function idleTestOverrideMs() {
  // Test hook: lets the self-test exercise the idle timer quickly.
  const override = Number(process.env.GIFDECK_TEST_IDLE_MS);
  if (Number.isFinite(override) && override >= 100) return Math.floor(override);
  return 0;
}

function idleTimeoutMs() {
  return idleTestOverrideMs() || state.saver.idleMinutes * 60000;
}

function stopIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function canAutoStartNow() {
  return !!state.saver.autoStart && !screensaverActive && !saverBlocked && !shuttingDown &&
    !backupJob && sceneRecovery !== 'pending' &&
    state.saver.items.length > 0 && hasPlayableSaverItems() && hasKeypadInstances();
}

function refreshIdleTimer(reason) {
  stopIdleTimer();
  if (!canAutoStartNow()) return;
  if (phase !== 'ready' && phase !== 'error') return;
  if (upload || uploadBusy) return;
  const wait = Math.max(0, lastActivityAt + idleTimeoutMs() - Date.now());
  idleTimer = setTimeout(idleTick, wait);
}

function idleTick() {
  idleTimer = null;
  if (screensaverActive || shuttingDown) return;
  if (!canAutoStartNow()) return;
  if (phase !== 'ready' && phase !== 'error') { refreshIdleTimer('idle-wait'); return; }
  if (upload || uploadBusy) { idleTimer = setTimeout(idleTick, 500); return; }
  if (Date.now() + 2 < lastActivityAt + idleTimeoutMs()) { refreshIdleTimer('idle-early'); return; }
  const result = startScreensaver('idle');
  if (!result.ok && result.retry && canAutoStartNow()) idleTimer = setTimeout(idleTick, 500);
}

function resetIdle(reason) {
  lastActivityAt = Date.now();
  refreshIdleTimer(reason || 'activity');
}

function scheduleSaverTick() {
  stopSaverTimer();
  if (!screensaverActive || displayOff || phase !== 'ready' || !hasPlayableInstances()) return;
  if (!state.saver.items.length) return;
  const wait = Math.max(4, saverDueAt - Date.now());
  saverTimer = setTimeout(saverTick, wait);
}

function saverTick() {
  saverTimer = null;
  if (!screensaverActive || displayOff || phase !== 'ready') return;
  if (!hasPlayableInstances()) return; // syncDeck schedules again when keys return
  if (upload || uploadBusy) {
    // Let an upload (including a playlist preflight build) finish first so two
    // tilesets are not built at the same time.
    saverDueAt = Date.now() + 250;
    scheduleSaverTick();
    return;
  }
  if (Date.now() + 1 >= saverDueAt) {
    advanceSaver();
    return;
  }
  scheduleSaverTick();
}

function advanceSaver() {
  if (!screensaverActive || displayOff) return;
  stopSaverTimer();
  const count = state.saver.items.length;
  if (!count) {
    stopScreensaverInternal('screensaver-empty');
    return;
  }
  saverIndex = state.saver.shuffle ? nextShuffleIndex() : (saverIndex + 1) % count;
  void rebuild('screensaver-next');
}

function stopScreensaverInternal(reason) {
  const wasActive = screensaverActive;
  endSaverDisplay();
  stopSaverTimer();
  stopIdleTimer();
  runtimePaused = false;
  if (state.saver.running) {
    state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
    persistState();
  }
  if (wasActive) {
    lastActivityAt = Date.now();
    void rebuild(reason || 'screensaver-stop');
  } else {
    broadcastStatus();
  }
  refreshIdleTimer(reason || 'screensaver-stop');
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

function scheduleRebuildRetry(seq, reason) {
  setTimeout(() => {
    if (seq !== buildSeq || shuttingDown || !connected) return;
    void rebuild(reason);
  }, 30);
}

async function rebuild(reason) {
  if (!connected) return { ok: false, message: 'Not connected to Stream Controller.' };
  if (buildHandle) buildHandle.cancelled = true;
  const seq = ++buildSeq;
  const handle = { cancelled: false };
  buildHandle = handle;

  // Keep the brightness of a fade that a newer rebuild interrupts, so the
  // next fade-out starts where the screen is now instead of flashing bright.
  const fadeStartBrightness = displayOff ? 0 : (fadeActive ? fadeBrightness : 1);
  wakeFadeToken += 1;
  clearFadeState();
  stopTimer();
  stopSaverTimer();
  if (geometryTimer) { clearTimeout(geometryTimer); geometryTimer = null; }
  phase = 'loading';
  lastError = '';
  buildProgress = 0;
  lastProgressBroadcast = 0;
  statusNote = reason === 'upload' ? 'Preparing frames…' : 'Loading…';
  broadcastStatus();

  let source = null;
  let showingSaver = false;
  let fallbackNote = '';
  let saverRenderItem = null;
  try {
    if (screensaverActive) {
      source = pickSaverSource(saverIndex);
      if (source) {
        saverIndex = source.itemIndex;
        showingSaver = true;
        saverRenderItem = state.saver.items[saverIndex] || null;
      } else {
        // None of the playlist files can be read: stop the screensaver and show the main GIF.
        endSaverDisplay();
        if (state.saver.running) { state.saver.running = false; persistState(); }
        fallbackNote = 'The screensaver playlist files were missing, so the main GIF is showing.';
      }
    }
    if (!source) source = resolveMainSource();
    const cfg = computeDeckConfig();
    const previousIdentity = frameSet ? mediaIdentity(activeMeta) : '';
    const nextIdentity = mediaIdentity(source.meta);
    const fadeWanted = state.saver.fadeMs > 0 && !displayOff && !!frameSet &&
      !!previousIdentity && previousIdentity !== nextIdentity &&
      hasPlayableInstances() && panelMatchesConfig(frameSet.panel, cfg);
    let fadePainted = false;
    if (fadeWanted) {
      const fadedOut = await fadeOutToBlack(seq, handle, fadeStartBrightness);
      if (!fadedOut || seq !== buildSeq || handle.cancelled) {
        return { ok: false, cancelled: true, message: 'Cancelled' };
      }
    }
    const renderOptions = showingSaver && saverRenderItem && saverRenderItem.fit
      ? normalizeOptions({ ...state.options, fit: saverRenderItem.fit })
      : state.options;
    const result = await buildMediaFrames(
      source.buffer,
      renderOptions,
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
      },
      {}
    );
    if (seq !== buildSeq || handle.cancelled) {
      return { ok: false, cancelled: true, message: 'Cancelled' };
    }

    frameSet = result;
    activeMeta = source.meta;
    currentFrameIndex = 0;
    buildProgress = 1;
    lastError = '';
    const cfgNow = computeDeckConfig();
    const geometryMismatch = !panelMatchesConfig(result.panel, cfgNow);
    if (fadeWanted) {
      if (geometryMismatch) {
        clearFadeState();
        paintAll(0);
      } else {
        const fadedIn = await fadeInFromBlack(seq, handle, result);
        if (!fadedIn.ok) return { ok: false, cancelled: true, message: 'Cancelled' };
        fadePainted = fadedIn.painted;
        if (seq !== buildSeq || handle.cancelled) {
          return { ok: false, cancelled: true, message: 'Cancelled' };
        }
      }
    }
    phase = 'ready';
    statusNote = showingSaver ? '' : (source.note || fallbackNote || '');
    if (showingSaver) {
      const dueItem = state.saver.items[saverIndex] || null;
      saverDueAt = Date.now() + saverIntervalMs(dueItem);
      // A rebuild while the screen is dark (for example after removing the
      // current item) starts a fresh item; wake gives it a full interval.
      if (displayOff) saverRemainingMs = saverIntervalMs(dueItem);
    }
    if (frameSet.options.speed !== state.options.speed) retimeFrames(state.options.speed);
    if (buildHandle === handle) buildHandle = null;

    let deferTimers = false;
    if (geometryMismatch) {
      geometryRebuildPending = true;
      for (const inst of instances.values()) sendSplash(inst);
    }
    if (geometryRebuildPending) {
      geometryRebuildPending = false;
      deferTimers = true;
      scheduleGeometryRebuild(0);
    } else if (!runtimePaused) {
      startPlayback(!fadePainted);
    } else if (!fadePainted) {
      paintAll(currentFrameIndex);
    }
    if (showingSaver) {
      stopIdleTimer();
      registerSaverDevicesForActive();
      scheduleTakeoverCheck();
      if (!deferTimers) scheduleSaverTick();
      refreshScreenOffTimer();
    } else {
      refreshIdleTimer('rebuild');
    }
    broadcastStatus();
    const label = showingSaver
      ? `Screensaver ${saverIndex + 1}/${state.saver.items.length}: ${activeMeta.name}`
      : activeMeta.name;
    log(`Ready: ${label} (${result.kind === 'image' ? 'image' : 'GIF'} ${result.width}x${result.height}, ` +
      `${result.frames.length} ${result.frames.length === 1 ? 'frame' : 'frames'}, ` +
      `${result.panel.cols}x${result.panel.rows} keys at ${result.panel.tileSize}px, ` +
      `${result.kind === 'image' ? 'still' : `${Math.round(result.durationMs)} ms loop`}, ` +
      `${formatBytes(result.cacheBytes)} cached)`);
    return { ok: true };
  } catch (err) {
    if (seq !== buildSeq || (err && err.cancelled)) {
      return { ok: false, cancelled: true, message: 'Cancelled' };
    }
    lastError = humanizeError(err);
    log('Could not prepare media:', err && err.stack ? err.stack : err);
    if (buildHandle === handle) buildHandle = null;

    if (showingSaver) {
      // A playlist file failed to render. Remove it and move on so one bad file cannot block the loop.
      const badId = source && source.meta ? source.meta.mediaId : '';
      log('Screensaver item failed:', badId, err && err.message ? err.message : err);
      if (badId) {
        const remaining = state.saver.items.filter((item) => item.id !== badId);
        const canContinue = remaining.some((item) => fs.existsSync(saverFile(item)));
        state = normalizeStored({
          ...state,
          saver: { ...state.saver, items: remaining, running: canContinue ? state.saver.running : false },
        });
        saveDiskState(state);
        if (ws && !ws.closed) {
          ws.send(JSON.stringify({ event: 'setGlobalSettings', context: PLUGIN_UUID, payload: state }));
        }
        pruneMedia();
        if (canContinue) {
          saverIndex = saverIndex % state.saver.items.length;
          statusNote = 'A playlist file could not be read and was removed. Loading the next item…';
          broadcastStatus();
          scheduleRebuildRetry(seq, 'screensaver-next');
          return { ok: false, message: lastError };
        }
      }
      endSaverDisplay();
      stopSaverTimer();
      if (state.saver.running) {
        state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
        saveDiskState(state);
        if (ws && !ws.closed) {
          ws.send(JSON.stringify({ event: 'setGlobalSettings', context: PLUGIN_UUID, payload: state }));
        }
      }
      statusNote = 'The screensaver stopped because its files could not be read.';
      broadcastStatus();
      scheduleRebuildRetry(seq, 'screensaver-stop');
      return { ok: false, message: lastError };
    }

    if (frameSet) {
      phase = 'ready';
      statusNote = '';
      clearFadeState();
      if (!runtimePaused) startPlayback(true);
      else paintAll(currentFrameIndex);
    } else {
      phase = 'error';
    }
    if (geometryRebuildPending && phase !== 'loading') {
      geometryRebuildPending = false;
      scheduleGeometryRebuild(0);
    }
    refreshIdleTimer('rebuild-error');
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

function applyStoredState(next, reason) {
  state = next;
  runtimePaused = false;
  saveDiskState(state);
  const wasActive = screensaverActive;
  const canRun = state.saver.running && hasPlayableSaverItems();
  if (canRun && recoveryBlocking()) {
    screensaverActive = false;
    saverIndex = 0;
    shuffleOrder = [];
  } else if (canRun) {
    let idx = wasActive ? saverIndex : pickStartSaverIndex();
    if (idx < 0 || idx >= state.saver.items.length) idx = 0;
    if (!wasActive) {
      screensaverActive = true;
      saverIndex = idx;
      resetSaverPressState();
      clearTakeoverState();
      resetScreenOffState();
      saverActivityAt = Date.now();
      if (state.saver.shuffle) resetShuffleQueue(saverIndex);
    } else {
      saverIndex = idx;
      if (state.saver.shuffle) resetShuffleQueue(saverIndex);
      else shuffleOrder = [];
      if (displayOff && !state.saver.screenOffMinutes) wakeDisplayFromOff('settings');
    }
  } else {
    endSaverDisplay();
    stopSaverTimer();
    if (state.saver.running) {
      state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
      saveDiskState(state);
      if (ws && !ws.closed) {
        ws.send(JSON.stringify({ event: 'setGlobalSettings', context: PLUGIN_UUID, payload: state }));
      }
    }
  }
  pruneMedia();
  void rebuild(reason);
}

function onGlobalSettings(rawSettings) {
  const incoming = rawSettings && typeof rawSettings === 'object' ? rawSettings : null;
  const hasValid = !!(incoming && SUPPORTED_STATE_VERSIONS.includes(incoming.version));
  if (!globalSettingsLoaded) {
    globalSettingsLoaded = true;
    if (hasValid) {
      const next = normalizeStored(incoming);
      if (!stateEquals(next, state)) {
        applyStoredState(next, 'settings');
      } else {
        pruneMedia();
        // Upgrade older app settings to the current state version.
        if (incoming.version !== STATE_VERSION) persistState();
      }
    } else if (diskStateExisted) {
      // Restore the plugin's saved state into app-managed global settings.
      pruneMedia();
      persistState();
    } else {
      pruneMedia();
    }
    return;
  }
  // Later broadcasts are normally echoes of our own setGlobalSettings calls.
  if (hasValid) {
    const next = normalizeStored(incoming);
    if (!stateEquals(next, state)) applyStoredState(next, 'external');
  }
}

// ---------------------------------------------------------------------------
// Property Inspector requests
// ---------------------------------------------------------------------------
function handleSetOptions(msg, action) {
  if (rejectBackupBusy(action)) return;
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the current file to finish first.');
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
  if (rejectBackupBusy(action)) return;
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the current file to finish first.');
    return;
  }
  const finish = (ok, message) => {
    uploadBusy = false;
    resetIdle('demo');
    sendToPI(action, { type: 'demoDone', ok, message: message || '' });
    broadcastStatus();
  };
  if (!state.gifId && !screensaverActive && phase !== 'error') {
    finish(true);
    return;
  }
  const previous = normalizeStored(state);
  uploadBusy = true;
  endSaverDisplay();
  stopSaverTimer();
  runtimePaused = false;
  state = normalizeStored({
    ...state,
    gifId: '',
    gifName: DEMO_NAME,
    gifSize: 0,
    saver: { ...state.saver, running: false },
  });
  persistState();
  try {
    const result = await rebuild('demo');
    if (result.ok) {
      pruneGifs('');
      finish(true);
    } else if (result.cancelled) {
      finish(false, 'The demo switch was interrupted. Try again.');
    } else {
      state = normalizeStored({ ...previous, saver: { ...previous.saver, running: false } });
      endSaverDisplay();
      persistState();
      finish(false, result.message || 'Could not load the demo GIF.');
    }
  } catch (err) {
    state = normalizeStored({ ...previous, saver: { ...previous.saver, running: false } });
    endSaverDisplay();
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
  if (rejectBackupBusy(action)) return;
  const p = msg.payload || {};
  const uploadId = typeof p.uploadId === 'string' ? p.uploadId.slice(0, 80) : '';
  const target = p.target === 'playlist' ? 'playlist' : 'main';
  if (uploadBusy) {
    replyError(action, 'Another file is still being prepared. Wait for it to finish.');
    return;
  }
  if (upload) {
    replyError(action, 'Another upload is already in progress.');
    return;
  }
  const size = Math.floor(Number(p.size));
  const name = cleanName(p.name, target === 'playlist' ? 'Image' : 'My GIF');
  if (!uploadId) { replyError(action, 'The upload could not be started.'); return; }
  if (!Number.isFinite(size) || size <= 0) {
    replyError(action, target === 'playlist' ? 'The selected file is empty.' : 'The selected GIF is empty.');
    return;
  }
  if (size > LIMITS.maxSourceBytes) {
    replyError(action, `${target === 'playlist' ? 'This file is' : 'This GIF is'} ${formatBytes(size)}. The maximum is 32 MB.`);
    return;
  }
  if (target === 'playlist' && state.saver.items.length >= MAX_SAVER_ITEMS) {
    replyError(action, `The playlist is full (${MAX_SAVER_ITEMS} items). Remove an item first.`);
    return;
  }
  upload = {
    id: uploadId,
    name,
    size,
    received: 0,
    chunks: [],
    action: action || TILE_UUID,
    target,
    startedAt: Date.now(),
  };
  sendToPI(upload.action, { type: 'uploadReady', uploadId, size, target });
  broadcastStatus();
}

function abortUpload(message) {
  const job = upload;
  upload = null;
  refreshIdleTimer('upload-abort');
  if (job) sendToPI(job.action, { type: 'uploadDone', uploadId: job.id, ok: false, message });
  broadcastStatus();
}

function handleUploadChunk(msg, action) {
  const p = msg.payload || {};
  if (!upload || p.uploadId !== upload.id) {
    replyError(action, 'The upload expired. Try again.');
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
    replyError(action, 'The upload expired. Try again.');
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
      outcome = { ok: false, message: 'Could not prepare this file.' };
    }
    // Clear the busy flag before the terminal reply so the status that follows
    // uploadDone already shows the panel unlocked.
    uploadBusy = false;
    resetIdle('upload-end');
    sendToPI(job.action, {
      type: 'uploadDone',
      uploadId: job.id,
      ok: !!outcome.ok,
      message: outcome.ok ? '' : outcome.message || '',
    });
    if (outcome.ok) {
      log(job.target === 'playlist'
        ? `Added to screensaver playlist: ${job.name} (${formatBytes(job.size)})`
        : `Uploaded GIF: ${job.name} (${formatBytes(job.size)})`);
    }
    broadcastStatus();
  })();
}

async function finishPlaylistUpload(job, buffer) {
  const fail = (message) => ({ ok: false, message });
  if (state.saver.items.length >= MAX_SAVER_ITEMS) {
    return fail(`The playlist is full (${MAX_SAVER_ITEMS} items). Remove an item first.`);
  }
  let meta;
  try {
    meta = inspectPlaylistMedia(buffer);
  } catch (err) {
    return fail(humanizeError(err));
  }
  const id = crypto.createHash('sha256').update(buffer).digest('hex').slice(0, 24);
  if (state.saver.items.some((item) => item.id === id)) {
    return fail('That file is already in the screensaver playlist.');
  }
  const item = { id, name: job.name, ...meta };
  // Render the file once before saving it. Rejected files never touch the disk,
  // and no saved playlist file exists outside the state keep-set.
  try {
    const cfg = computeDeckConfig();
    await buildMediaFrames(buffer, state.options, { cols: cfg.cols, rows: cfg.rows, tileSize: cfg.tileSize }, {});
  } catch (err) {
    return fail(humanizeError(err));
  }
  // Check again after the await in case the playlist filled up or the same file
  // arrived while the preflight build was running.
  if (state.saver.items.length >= MAX_SAVER_ITEMS) {
    return fail(`The playlist is full (${MAX_SAVER_ITEMS} items). Remove an item first.`);
  }
  if (state.saver.items.some((entry) => entry.id === id)) {
    return fail('That file is already in the screensaver playlist.');
  }
  const file = path.join(MEDIA_DIR, `${id}.${MEDIA_EXT[item.format]}`);
  try {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    atomicWrite(file, buffer);
  } catch (err) {
    log('Could not save playlist file:', err.message);
    return fail('The file could not be saved to disk.');
  }
  state = normalizeStored({
    ...state,
    saver: { ...state.saver, items: [...state.saver.items, item] },
  });
  persistState();
  if (screensaverActive && state.saver.shuffle) resetShuffleQueue(saverIndex);
  resetIdle('playlist-add');
  return { ok: true, message: '' };
}

async function finishUpload(job) {
  const fail = (message) => ({ ok: false, message });
  if (job.received !== job.size) return fail('The upload was incomplete. Try again.');
  const buffer = Buffer.concat(job.chunks);
  job.chunks = null;
  if (job.target === 'playlist') return finishPlaylistUpload(job, buffer);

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

  const previous = normalizeStored(state);
  endSaverDisplay();
  stopSaverTimer();
  state = normalizeStored({
    ...state,
    gifId,
    gifName: job.name,
    gifSize: buffer.length,
    saver: { ...state.saver, running: false },
  });
  runtimePaused = false;
  persistState();

  const result = await rebuild('upload');
  if (result.ok) {
    pruneGifs(gifId);
    return { ok: true, message: '' };
  }
  const stillCurrent = state.gifId === gifId;
  if (stillCurrent) {
    state = normalizeStored({ ...previous, saver: { ...previous.saver, running: false } });
    endSaverDisplay();
    persistState();
  }
  try { if (state.gifId !== gifId && fs.existsSync(file)) fs.unlinkSync(file); } catch (_) { /* ignore */ }
  return fail(result.message || 'Could not prepare this GIF.');
}

function startScreensaver(source) {
  if (upload || uploadBusy) {
    return { ok: false, retry: true, message: 'Wait for the current file to finish first.' };
  }
  if (backupJob) {
    return { ok: false, retry: true, message: 'Wait for the backup to finish first.' };
  }
  if (recoveryBlocking()) {
    return { ok: false, retry: true, message: 'Restoring your previous scene. Try again in a moment.' };
  }
  if (screensaverActive) return { ok: true, already: true };
  if (!state.saver.items.length) {
    return { ok: false, message: 'Add at least one GIF or image to the playlist first.' };
  }
  const first = pickStartSaverIndex();
  if (first < 0) {
    return { ok: false, message: 'The playlist files are missing. Add them again.' };
  }
  state.saver.running = true;
  persistState();
  screensaverActive = true;
  runtimePaused = false;
  saverIndex = first;
  resetSaverPressState();
  clearTakeoverState();
  resetScreenOffState();
  saverActivityAt = Date.now();
  // Every stop needs a fresh double-click on the screensaver keys. The deck
  // press that starts the screen saver does not count as a stop press, but
  // the other signals from that same physical press (keyUpCord,
  // stopBackground) must still merge into it instead of counting as one.
  if (source === 'deck') {
    lastSaverSignalAt = Date.now();
    lastSaverSignalSource = 'keyUp';
  }
  stopIdleTimer();
  clearRestoreState();
  registerSaverDevicesForActive();
  refreshScreenOffTimer();
  log(`Screensaver started (${source || 'panel'})`);
  scheduleTakeoverCheck();
  void rebuild('screensaver-start');
  return { ok: true };
}

function handleStartScreensaver(action) {
  if (rejectBackupBusy(action)) return;
  const result = startScreensaver('panel');
  if (!result.ok) replyError(action, result.message);
  else if (result.already) replyStatus(action);
}

function handleStopScreensaver(action) {
  if (!screensaverActive && !state.saver.running) {
    replyStatus(action);
    return;
  }
  stopScreensaverInternal('screensaver-stop');
}

function handleSetSaverOptions(msg, action) {
  if (rejectBackupBusy(action)) return;
  const p = msg.payload || {};
  const hasInterval = 'intervalSec' in p;
  const hasIdle = 'idleMinutes' in p;
  const hasAuto = 'autoStart' in p;
  const hasShuffle = 'shuffle' in p;
  const hasScreenOff = 'screenOffMinutes' in p;
  const hasFade = 'fadeMs' in p;
  const hasWakeFade = 'wakeFadeMs' in p;
  if (!hasInterval && !hasIdle && !hasAuto && !hasShuffle && !hasScreenOff && !hasFade && !hasWakeFade) {
    replyStatus(action);
    return;
  }
  let intervalSec = state.saver.intervalSec;
  let idleMinutes = state.saver.idleMinutes;
  let autoStart = state.saver.autoStart;
  let shuffle = state.saver.shuffle;
  let screenOffMinutes = state.saver.screenOffMinutes;
  let fadeMs = state.saver.fadeMs;
  let wakeFadeMs = state.saver.wakeFadeMs;
  if (hasInterval) {
    const sec = Number(p.intervalSec);
    if (!SAVER_INTERVALS_SEC.includes(sec)) {
      replyError(action, 'Choose a screensaver time of 30 seconds, 1 minute, 2 minutes, or 5 minutes.');
      return;
    }
    intervalSec = sec;
  }
  if (hasIdle) {
    const minutes = Number(p.idleMinutes);
    if (!SAVER_IDLE_MINUTES.includes(minutes)) {
      replyError(action, 'Choose an idle time from 1 to 5 minutes.');
      return;
    }
    idleMinutes = minutes;
  }
  if (hasAuto) {
    if (typeof p.autoStart !== 'boolean') {
      replyError(action, 'Auto-start must be on or off.');
      return;
    }
    autoStart = p.autoStart;
  }
  if (hasShuffle) {
    if (typeof p.shuffle !== 'boolean') {
      replyError(action, 'Shuffle must be on or off.');
      return;
    }
    shuffle = p.shuffle;
  }
  if (hasScreenOff) {
    const minutes = Number(p.screenOffMinutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_SAVER_SCREEN_OFF_MINUTES) {
      replyError(action, 'Choose a screen-off time from 0 (Never) to 1440 minutes.');
      return;
    }
    screenOffMinutes = minutes;
  }
  if (hasFade) {
    const chosenFade = Number(p.fadeMs);
    if (!Number.isInteger(chosenFade) || !FADE_MS_CHOICES.includes(chosenFade)) {
      replyError(action, 'Choose a fade time from Off, 0.25 seconds, 0.5 seconds, 1 second, or 2 seconds.');
      return;
    }
    fadeMs = chosenFade;
  }
  if (hasWakeFade) {
    const chosenWakeFade = Number(p.wakeFadeMs);
    if (!Number.isInteger(chosenWakeFade) || !FADE_MS_CHOICES.includes(chosenWakeFade)) {
      replyError(action, 'Choose a wake fade time from Off, 0.25 seconds, 0.5 seconds, 1 second, or 2 seconds.');
      return;
    }
    wakeFadeMs = chosenWakeFade;
  }
  const intervalChanged = intervalSec !== state.saver.intervalSec;
  const idleChanged = idleMinutes !== state.saver.idleMinutes || autoStart !== state.saver.autoStart || shuffle !== state.saver.shuffle;
  const shuffleChanged = shuffle !== state.saver.shuffle;
  const screenOffChanged = screenOffMinutes !== state.saver.screenOffMinutes;
  const fadeChanged = fadeMs !== state.saver.fadeMs;
  const wakeFadeChanged = wakeFadeMs !== state.saver.wakeFadeMs;
  if (!intervalChanged && !idleChanged && !screenOffChanged && !fadeChanged && !wakeFadeChanged) {
    replyStatus(action);
    return;
  }
  state.saver.intervalSec = intervalSec;
  state.saver.idleMinutes = idleMinutes;
  state.saver.autoStart = autoStart;
  state.saver.shuffle = shuffle;
  state.saver.screenOffMinutes = screenOffMinutes;
  state.saver.fadeMs = fadeMs;
  state.saver.wakeFadeMs = wakeFadeMs;
  persistState();
  if (shuffleChanged) {
    if (shuffle) resetShuffleQueue(screensaverActive ? saverIndex : -1);
    else shuffleOrder = [];
  }
  const currentItem = currentSaverItem();
  if (intervalChanged && screensaverActive && phase === 'ready' && !(currentItem && currentItem.intervalSec)) {
    if (displayOff) saverRemainingMs = saverIntervalMs(currentItem);
    else {
      saverDueAt = Date.now() + saverIntervalMs(currentItem);
      scheduleSaverTick();
    }
  }
  if (screenOffChanged) {
    if (!screenOffMinutes && displayOff) wakeDisplayFromOff('settings');
    else if (screensaverActive && !displayOff) refreshScreenOffTimer();
  }
  if (idleChanged) resetIdle('saver-options');
  broadcastStatus();
}

function handleRemoveSaverItem(msg, action) {
  if (rejectBackupBusy(action)) return;
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the current file to finish first.');
    return;
  }
  const p = msg.payload || {};
  const id = typeof p.id === 'string' ? p.id : '';
  const idx = state.saver.items.findIndex((item) => item.id === id);
  if (idx < 0) {
    replyStatus(action);
    return;
  }
  const wasCurrent = screensaverActive && idx === saverIndex;
  state.saver.items.splice(idx, 1);
  if (screensaverActive) {
    if (!state.saver.items.length) {
      stopScreensaverInternal('screensaver-empty');
      pruneMedia();
      return;
    }
    if (wasCurrent) {
      saverIndex = saverIndex % state.saver.items.length;
      state = normalizeStored(state);
      if (state.saver.shuffle) resetShuffleQueue(saverIndex);
      else shuffleOrder = [];
      persistState();
      pruneMedia();
      void rebuild('screensaver-next');
      return;
    }
    if (idx < saverIndex) saverIndex--;
    if (state.saver.shuffle) resetShuffleQueue(saverIndex);
    else shuffleOrder = [];
  }
  state = normalizeStored(state);
  persistState();
  pruneMedia();
  refreshIdleTimer('playlist-edit');
  broadcastStatus();
}

function handleMoveSaverItem(msg, action) {
  if (rejectBackupBusy(action)) return;
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the current file to finish first.');
    return;
  }
  const p = msg.payload || {};
  const id = typeof p.id === 'string' ? p.id : '';
  const delta = p.direction === 'up' ? -1 : p.direction === 'down' ? 1 : 0;
  const idx = state.saver.items.findIndex((item) => item.id === id);
  const target = idx + delta;
  if (!delta || idx < 0 || target < 0 || target >= state.saver.items.length) {
    replyStatus(action);
    return;
  }
  const currentId = screensaverActive && state.saver.items[saverIndex] ? state.saver.items[saverIndex].id : '';
  const items = [...state.saver.items];
  [items[idx], items[target]] = [items[target], items[idx]];
  state = normalizeStored({ ...state, saver: { ...state.saver, items } });
  if (currentId) {
    const nextIndex = state.saver.items.findIndex((item) => item.id === currentId);
    if (nextIndex >= 0) saverIndex = nextIndex;
  }
  if (screensaverActive) {
    if (state.saver.shuffle) resetShuffleQueue(saverIndex);
    else shuffleOrder = [];
  }
  persistState();
  broadcastStatus();
}

function handleSetSaverItemOptions(msg, action) {
  if (rejectBackupBusy(action)) return;
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the current file to finish first.');
    return;
  }
  const p = msg.payload || {};
  const id = typeof p.id === 'string' ? p.id : '';
  const idx = state.saver.items.findIndex((item) => item.id === id);
  if (idx < 0) {
    replyError(action, 'That playlist item is no longer in the playlist.');
    return;
  }
  const item = state.saver.items[idx];
  const hasInterval = 'intervalSec' in p;
  const hasFit = 'fit' in p;
  if (!hasInterval && !hasFit) {
    replyStatus(action);
    return;
  }
  const next = { ...item };
  if (hasInterval) {
    const value = p.intervalSec;
    if (value === null || value === '' || value === 'default') delete next.intervalSec;
    else {
      const sec = Number(value);
      if (!SAVER_INTERVALS_SEC.includes(sec)) {
        replyError(action, 'Choose a slide time of Default, 30 seconds, 1 minute, 2 minutes, or 5 minutes.');
        return;
      }
      next.intervalSec = sec;
    }
  }
  if (hasFit) {
    const value = p.fit;
    if (value === null || value === '' || value === 'default') delete next.fit;
    else if (value === 'fill' || value === 'fit') next.fit = value;
    else {
      replyError(action, 'Choose a picture fit of Default, Fill, or Fit.');
      return;
    }
  }
  const intervalChanged = next.intervalSec !== item.intervalSec;
  const fitChanged = next.fit !== item.fit;
  if (!intervalChanged && !fitChanged) {
    replyStatus(action);
    return;
  }
  const items = state.saver.items.map((entry, i) => (i === idx ? next : entry));
  state = normalizeStored({ ...state, saver: { ...state.saver, items } });
  persistState();
  const isCurrent = screensaverActive && idx === saverIndex;
  if (isCurrent && intervalChanged) {
    const ms = saverIntervalMs(state.saver.items[saverIndex]);
    if (displayOff) saverRemainingMs = ms;
    else if (phase === 'ready') {
      saverDueAt = Date.now() + ms;
      scheduleSaverTick();
    }
  }
  if (isCurrent && fitChanged && phase === 'ready') void rebuild('screensaver-item-options');
  broadcastStatus();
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

// ---------------------------------------------------------------------------
// Playlist and settings backup (single .gifdeck-backup file)
// ---------------------------------------------------------------------------
function backupChunkSize() {
  const override = Number(process.env.GIFDECK_TEST_BACKUP_CHUNK);
  if (Number.isFinite(override) && override >= 1024 && override <= 512 * 1024) return Math.floor(override);
  return BACKUP_CHUNK_SIZE;
}

function newTransferId() {
  return crypto.randomBytes(8).toString('hex');
}

function cleanTransferId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{4,80}$/.test(value) ? value : '';
}

function backupFileName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `GIF-Deck-Backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${BACKUP_EXPORT_EXT}`;
}

function closeBackupFd(job) {
  if (job && typeof job.fd === 'number') {
    try { fs.closeSync(job.fd); } catch (_) { /* ignore */ }
    job.fd = null;
  }
}

function removeIfExists(target) {
  try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) { /* ignore */ }
}

function cleanupBackupJobFiles(job) {
  if (!job) return;
  closeBackupFd(job);
  if (job.kind === 'import') {
    if (job.tmpFile) removeIfExists(job.tmpFile);
    if (job.stagingDir) removeIfExists(job.stagingDir);
  }
}

function cleanupStaleBackupFiles() {
  try {
    if (!fs.existsSync(DATA_DIR)) return;
    for (const entry of fs.readdirSync(DATA_DIR)) {
      if (/^backup-import-[A-Za-z0-9_-]+\.tmp$/.test(entry) || /^backup-import-[A-Za-z0-9_-]+$/.test(entry)) {
        removeIfExists(path.join(DATA_DIR, entry));
      }
    }
  } catch (_) { /* ignore */ }
}

function releaseBackupJob(job, reason) {
  if (!job) return;
  cleanupBackupJobFiles(job);
  if (backupJob === job) backupJob = null;
  if (reason) log(`Backup job cleared (${reason})`);
  refreshIdleTimer('backup-end');
  broadcastStatus();
}

function abortBackupJob(reason) {
  const job = backupJob;
  if (!job || job.finalizing) return;
  releaseBackupJob(job, reason || 'cancelled');
}

function buildBackupPlan() {
  if (!state.saver.items.length) {
    throw new GifError('backup_empty', 'Add at least one item to the playlist before you make a backup.');
  }
  const segments = [];
  const items = [];
  let mediaBytes = 0;
  for (const item of state.saver.items) {
    const file = saverFile(item);
    let stat;
    try { stat = fs.statSync(file); } catch (_) { stat = null; }
    if (!stat || !stat.isFile() || stat.size <= 0) {
      throw new GifError('backup_missing', `The playlist file for "${item.name}" is missing.`);
    }
    const meta = {
      id: item.id,
      name: item.name,
      kind: item.kind,
      format: item.format,
      size: stat.size,
      width: item.width,
      height: item.height,
      frames: item.frames,
      durationMs: item.durationMs,
    };
    if (item.intervalSec) meta.intervalSec = item.intervalSec;
    if (item.fit) meta.fit = item.fit;
    items.push(meta);
    segments.push({ file, size: stat.size });
    mediaBytes += stat.size;
  }
  const header = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    appVersion: VERSION,
    saver: {
      intervalSec: state.saver.intervalSec,
      autoStart: !!state.saver.autoStart,
      shuffle: !!state.saver.shuffle,
      idleMinutes: state.saver.idleMinutes,
      screenOffMinutes: state.saver.screenOffMinutes,
      fadeMs: state.saver.fadeMs,
      wakeFadeMs: state.saver.wakeFadeMs,
    },
    items,
  };
  const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
  if (headerJson.length > BACKUP_HEADER_LIMIT) {
    throw new GifError('backup_large', 'The playlist details are too large for a backup.');
  }
  const prefix = Buffer.alloc(BACKUP_MAGIC.length + 4);
  BACKUP_MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(headerJson.length, BACKUP_MAGIC.length);
  const headerBuffer = Buffer.concat([prefix, headerJson]);
  const total = headerBuffer.length + mediaBytes;
  if (total > MAX_BACKUP_BYTES) {
    throw new GifError('backup_large', `This backup would be ${formatBytes(total)}. The maximum is 256 MB.`);
  }
  return { headerBuffer, segments, total, itemCount: items.length, name: backupFileName() };
}

function handleBackupExportStart(msg, action) {
  if (backupJob) {
    replyError(action, 'Wait for the current backup to finish first.');
    return;
  }
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the current file to finish first.');
    return;
  }
  const p = msg.payload || {};
  let plan;
  try {
    plan = buildBackupPlan();
  } catch (err) {
    replyError(action, err instanceof GifError ? err.message : 'The backup could not be prepared.');
    return;
  }
  const transferId = cleanTransferId(p.transferId) || newTransferId();
  backupJob = {
    kind: 'export',
    id: transferId,
    action,
    name: plan.name,
    size: plan.total,
    sent: 0,
    headerBuffer: plan.headerBuffer,
    headerPos: 0,
    segments: plan.segments,
    segIndex: 0,
    segOffset: 0,
    fd: null,
    itemCount: plan.itemCount,
    startedAt: Date.now(),
    lastAt: Date.now(),
  };
  stopIdleTimer();
  log(`Backup export started: ${plan.itemCount} playlist items, ${formatBytes(plan.total)}`);
  sendToPI(action, { type: 'backupReady', transferId, name: plan.name, size: plan.total, itemCount: plan.itemCount });
  broadcastStatus();
}

function handleBackupExportPull(msg, action) {
  const p = msg.payload || {};
  const job = backupJob;
  if (!job || job.kind !== 'export' || p.transferId !== job.id) {
    replyError(action, 'The backup is no longer ready. Start again.');
    return;
  }
  job.lastAt = Date.now();
  try {
    const chunkSize = backupChunkSize();
    const out = Buffer.allocUnsafe(chunkSize);
    let filled = 0;
    while (filled < chunkSize && job.sent + filled < job.size) {
      if (job.headerPos < job.headerBuffer.length) {
        const n = Math.min(chunkSize - filled, job.headerBuffer.length - job.headerPos);
        job.headerBuffer.copy(out, filled, job.headerPos, job.headerPos + n);
        job.headerPos += n;
        filled += n;
        continue;
      }
      while (job.segIndex < job.segments.length && job.segOffset >= job.segments[job.segIndex].size) {
        closeBackupFd(job);
        job.segIndex += 1;
        job.segOffset = 0;
      }
      if (job.segIndex >= job.segments.length) break;
      const seg = job.segments[job.segIndex];
      if (typeof job.fd !== 'number') job.fd = fs.openSync(seg.file, 'r');
      const n = fs.readSync(job.fd, out, filled, Math.min(chunkSize - filled, seg.size - job.segOffset), job.segOffset);
      if (n <= 0) throw new Error('Unexpected end of playlist file');
      job.segOffset += n;
      filled += n;
    }
    if (!filled) throw new Error('No backup data');
    job.sent += filled;
    const done = job.sent >= job.size;
    if (done) closeBackupFd(job);
    sendToPI(job.action, {
      type: 'backupChunk',
      transferId: job.id,
      data: out.subarray(0, filled).toString('base64'),
      sent: job.sent,
      size: job.size,
      done,
    });
    if (done) {
      log(`Backup export finished: ${formatBytes(job.size)}`);
      releaseBackupJob(job, '');
    } else {
      const now = Date.now();
      if (now - backupLastBroadcast > 250) {
        backupLastBroadcast = now;
        broadcastStatus();
      }
    }
  } catch (err) {
    log('Backup export failed:', err && err.message ? err.message : String(err));
    releaseBackupJob(job, 'export failed');
    replyError(action, 'The backup could not be read. Try again.');
  }
}

function handleBackupImportStart(msg, action) {
  if (backupJob) {
    replyError(action, 'Wait for the current backup to finish first.');
    return;
  }
  if (upload || uploadBusy) {
    replyError(action, 'Wait for the current file to finish first.');
    return;
  }
  const p = msg.payload || {};
  const name = cleanName(p.name, 'Backup');
  const size = Math.floor(Number(p.size));
  if (!Number.isFinite(size) || size <= 0) {
    replyError(action, 'The backup file is empty.');
    return;
  }
  if (size > MAX_BACKUP_BYTES) {
    replyError(action, `This backup is ${formatBytes(size)}. The maximum is 256 MB.`);
    return;
  }
  if (size < BACKUP_MAGIC.length + 4 + 2) {
    replyError(action, 'This is not a GIF Deck backup file.');
    return;
  }
  const transferId = cleanTransferId(p.transferId) || newTransferId();
  const tmpFile = path.join(DATA_DIR, `backup-import-${transferId}.tmp`);
  let fd;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fd = fs.openSync(tmpFile, 'w');
  } catch (err) {
    log('Could not start backup import:', err.message);
    replyError(action, 'The backup could not be started.');
    return;
  }
  backupJob = {
    kind: 'import',
    id: transferId,
    action,
    name,
    size,
    received: 0,
    fd,
    tmpFile,
    stagingDir: path.join(DATA_DIR, `backup-import-${transferId}`),
    startedAt: Date.now(),
    lastAt: Date.now(),
    finalizing: false,
  };
  stopIdleTimer();
  log(`Backup import started: ${name} (${formatBytes(size)})`);
  sendToPI(action, { type: 'backupImportReady', transferId, name, size });
  broadcastStatus();
}

function handleBackupImportChunk(msg, action) {
  const p = msg.payload || {};
  const job = backupJob;
  if (!job || job.kind !== 'import' || p.transferId !== job.id) {
    replyError(action, 'The backup upload expired. Try again.');
    return;
  }
  job.lastAt = Date.now();
  if (typeof p.data !== 'string') {
    releaseBackupJob(job, 'invalid chunk');
    replyError(action, 'The backup data was not valid.');
    return;
  }
  let chunk;
  try { chunk = Buffer.from(p.data, 'base64'); } catch (_) { chunk = Buffer.alloc(0); }
  if (!chunk.length || chunk.length > 128 * 1024) {
    releaseBackupJob(job, 'invalid chunk');
    replyError(action, 'The backup data was not valid.');
    return;
  }
  if (job.received + chunk.length > job.size) {
    releaseBackupJob(job, 'oversize');
    replyError(action, 'The backup upload size did not match the file.');
    return;
  }
  try {
    let written = 0;
    while (written < chunk.length) {
      const n = fs.writeSync(job.fd, chunk, written, chunk.length - written, job.received + written);
      if (n <= 0) throw new Error('write failed');
      written += n;
    }
  } catch (err) {
    log('Backup import write failed:', err.message);
    releaseBackupJob(job, 'write failed');
    replyError(action, 'The backup could not be saved. Try again.');
    return;
  }
  job.received += chunk.length;
  sendToPI(job.action, { type: 'backupImportAck', transferId: job.id, received: job.received, size: job.size });
  const now = Date.now();
  if (now - backupLastBroadcast > 250 || job.received === job.size) {
    backupLastBroadcast = now;
    broadcastStatus();
  }
}

function readExactFd(fd, buf, length, position) {
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, position + got);
    if (n <= 0) throw new Error('unexpected end of backup');
    got += n;
  }
}

async function finishBackupImport(job) {
  const fail = (message) => ({ ok: false, message });
  let fd;
  try { fd = fs.openSync(job.tmpFile, 'r'); } catch (_) { return fail('The backup file could not be read.'); }
  try {
    if (job.size < 14) return fail('This is not a GIF Deck backup file.');
    const prefix = Buffer.alloc(BACKUP_MAGIC.length + 4);
    readExactFd(fd, prefix, prefix.length, 0);
    if (!prefix.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC)) return fail('This is not a GIF Deck backup file.');
    const headerLen = prefix.readUInt32BE(BACKUP_MAGIC.length);
    if (headerLen <= 0 || headerLen > BACKUP_HEADER_LIMIT || prefix.length + headerLen > job.size) {
      return fail('The backup file is damaged.');
    }
    const headerBuf = Buffer.alloc(headerLen);
    readExactFd(fd, headerBuf, headerLen, prefix.length);
    let header;
    try { header = JSON.parse(headerBuf.toString('utf8')); } catch (_) { return fail('The backup file is damaged.'); }
    if (!header || header.format !== BACKUP_FORMAT) return fail('This is not a GIF Deck backup file.');
    if (header.version !== BACKUP_VERSION) {
      return fail('This backup was made by a newer GIF Deck version. Update GIF Deck and try again.');
    }
    if (!header.saver || typeof header.saver !== 'object') return fail('The backup file is damaged.');
    if (!Array.isArray(header.items) || !header.items.length) return fail('The backup has no playlist items.');
    if (header.items.length > MAX_SAVER_ITEMS) return fail(`The backup has more than ${MAX_SAVER_ITEMS} playlist items.`);
    let dataOffset = prefix.length + headerLen;
    const staged = [];
    const seen = new Set();
    const cfg = computeDeckConfig();
    try { fs.mkdirSync(job.stagingDir, { recursive: true }); } catch (_) { return fail('The backup could not be restored.'); }
    for (const raw of header.items) {
      if (!raw || typeof raw !== 'object') return fail('The backup file is damaged.');
      const format = ['gif', 'png', 'jpeg'].includes(raw.format) ? raw.format : '';
      const size = Number(raw.size);
      if (!format || !Number.isInteger(size) || size <= 0 || size > LIMITS.maxSourceBytes) {
        return fail('The backup contains an item with an invalid file size.');
      }
      if (dataOffset + size > job.size) return fail('The backup file is cut off.');
      const buf = Buffer.alloc(size);
      readExactFd(fd, buf, size, dataOffset);
      dataOffset += size;
      const detected = detectMediaFormat(buf);
      if (!detected || detected !== format) {
        return fail('The backup contains a file that is not a valid GIF, PNG, or JPEG image.');
      }
      let meta;
      try { meta = inspectPlaylistMedia(buf); } catch (err) { return fail(humanizeError(err)); }
      if (meta.format !== format) return fail('The backup contains a file that is not a valid GIF, PNG, or JPEG image.');
      const id = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
      if (seen.has(id)) return fail('The backup contains the same file more than once.');
      // Match the upload path: render the file once before accepting it, so a
      // backup cannot add an item that would fail later during playback.
      try {
        await buildMediaFrames(buf, state.options, { cols: cfg.cols, rows: cfg.rows, tileSize: cfg.tileSize }, {});
      } catch (err) {
        return fail(humanizeError(err));
      }
      seen.add(id);
      const item = { id, name: cleanName(raw.name, meta.kind === 'gif' ? 'Animation' : 'Image'), ...meta };
      const interval = Number(raw.intervalSec);
      if (SAVER_INTERVALS_SEC.includes(interval)) item.intervalSec = interval;
      if (raw.fit === 'fill' || raw.fit === 'fit') item.fit = raw.fit;
      fs.writeFileSync(path.join(job.stagingDir, `${id}.${MEDIA_EXT[format]}`), buf);
      staged.push(item);
    }
    if (dataOffset !== job.size) return fail('The backup file has extra data at the end.');
    const settings = normalizeSaver({ ...header.saver, running: false, items: staged });
    // Move the checked files first. If the disk fails here, the running saver,
    // main GIF and saved state are still untouched.
    try {
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      for (const item of staged) {
        const name = `${item.id}.${MEDIA_EXT[item.format]}`;
        const src = path.join(job.stagingDir, name);
        const dest = path.join(MEDIA_DIR, name);
        try { fs.renameSync(src, dest); } catch (_) {
          fs.copyFileSync(src, dest);
          try { fs.unlinkSync(src); } catch (__) { /* ignore */ }
        }
      }
    } catch (err) {
      log('Could not store restored playlist files:', err && err.message ? err.message : String(err));
      return fail('The backup could not be restored.');
    }
    if (screensaverActive || state.saver.running) {
      endSaverDisplay();
      stopSaverTimer();
      stopIdleTimer();
      runtimePaused = false;
      clearFadeState();
    }
    state = normalizeStored({ ...state, saver: { ...settings, running: false } });
    shuffleOrder = [];
    persistState();
    pruneMedia();
    void rebuild('backup-import');
    return { ok: true, itemCount: staged.length };
  } catch (err) {
    log('Could not read backup:', err && err.message ? err.message : String(err));
    return fail('The backup file is damaged.');
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }
}

function handleBackupImportEnd(msg, action) {
  const p = msg.payload || {};
  const job = backupJob;
  if (!job || job.kind !== 'import' || p.transferId !== job.id) {
    replyError(action, 'The backup upload expired. Try again.');
    return;
  }
  if (job.received !== job.size) {
    releaseBackupJob(job, 'incomplete');
    replyError(action, 'The backup upload was incomplete. Try again.');
    return;
  }
  closeBackupFd(job);
  job.finalizing = true;
  void (async () => {
    let outcome;
    try {
      outcome = await finishBackupImport(job);
    } catch (err) {
      log('Backup import failed:', err && err.stack ? err.stack : String(err));
      outcome = { ok: false, message: 'The backup could not be restored.' };
    }
    const message = outcome.ok ? '' : outcome.message || 'The backup could not be restored.';
    const itemCount = outcome.ok ? outcome.itemCount : 0;
    releaseBackupJob(job, outcome.ok ? '' : 'import failed');
    resetIdle('backup-import');
    sendToPI(job.action, { type: 'backupImportDone', transferId: job.id, ok: !!outcome.ok, message, itemCount });
    if (outcome.ok) log(`Backup restored: ${itemCount} playlist items and saver settings`);
    broadcastStatus();
  })();
}

function handleBackupCancel(msg, action) {
  const p = msg.payload || {};
  if (!backupJob || (p.transferId && p.transferId !== backupJob.id) || backupJob.finalizing) {
    replyStatus(action);
    return;
  }
  abortBackupJob('cancelled by panel');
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
  // Panel polling (getStatus) and backup pulls must not keep resetting the idle timer.
  if (payload.type !== 'getStatus' && payload.type !== 'backupExportPull' && payload.type !== 'backupImportChunk') resetIdle('panel');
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
    case 'startScreensaver':
      handleStartScreensaver(action);
      break;
    case 'stopScreensaver':
      handleStopScreensaver(action);
      break;
    case 'setSaverOptions':
      handleSetSaverOptions(msg, action);
      break;
    case 'removeSaverItem':
      handleRemoveSaverItem(msg, action);
      break;
    case 'moveSaverItem':
      handleMoveSaverItem(msg, action);
      break;
    case 'setSaverItemOptions':
      handleSetSaverItemOptions(msg, action);
      break;
    case 'backupExportStart':
      handleBackupExportStart(msg, action);
      break;
    case 'backupExportPull':
      handleBackupExportPull(msg, action);
      break;
    case 'backupImportStart':
      handleBackupImportStart(msg, action);
      break;
    case 'backupImportChunk':
      handleBackupImportChunk(msg, action);
      break;
    case 'backupImportEnd':
      handleBackupImportEnd(msg, action);
      break;
    case 'backupCancel':
      handleBackupCancel(msg, action);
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
  if (backupJob && !backupJob.finalizing) abortBackupJob('settings panel closed');
  if (upload) {
    abortUpload('The settings panel closed before the upload finished. Try again.');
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

function scheduleSaverPressReset() {
  if (saverPressResetTimer) { clearTimeout(saverPressResetTimer); saverPressResetTimer = null; }
  if (!screensaverActive || saverPresses <= 0) return;
  const wait = Math.max(0, lastSaverPressAt + DOUBLE_PRESS_MS - Date.now());
  saverPressResetTimer = setTimeout(() => {
    saverPressResetTimer = null;
    if (!screensaverActive) return;
    if (Date.now() < lastSaverPressAt + DOUBLE_PRESS_MS) { scheduleSaverPressReset(); return; }
    saverPresses = 0;
    broadcastStatus();
  }, wait + 10);
}

function handleSaverPress(source) {
  if (!screensaverActive) return false;
  const now = Date.now();
  // While the screen is dark, any deck tap only wakes the screen. The rest of
  // the signals from that same tap are swallowed by the wake guard so they
  // never count as the first half of a stop double-click.
  if (displayOff) {
    wakeDisplayFromOff(source);
    return true;
  }
  // A keyDown that wakes the screen can be held for a long time. Its signals
  // are swallowed until keyUp (or the safety limit) and for the short wake
  // guard after it, so a slow tap never leaves saverPresses at 1.
  if (wakePressOpen) {
    lastSaverSignalAt = now;
    lastSaverSignalSource = source;
    if (source === 'keyUp' || now - wakePressAt > WAKE_PRESS_MAX_MS) {
      wakePressOpen = false;
      wakeGuardUntil = now + WAKE_GUARD_MS;
    }
    return true;
  }
  if (now < wakeGuardUntil) {
    lastSaverSignalAt = now;
    lastSaverSignalSource = source;
    return true;
  }
  // One physical press can send stopBackground, keyUpCord and keyUp. Merge
  // different signals that arrive together. A double-click sends the same
  // kind of signal twice, so those two presses are counted separately. The
  // second press within 700 ms stops the screen saver and asks the host to
  // return to the scene and page that were active before the switch.
  if (lastSaverSignalAt && now - lastSaverSignalAt < SIGNAL_DEDUPE_MS && source !== lastSaverSignalSource) {
    lastSaverSignalAt = now;
    return false;
  }
  lastSaverSignalAt = now;
  lastSaverSignalSource = source;
  saverActivityAt = now;
  refreshScreenOffTimer();
  if (saverPresses > 0 && now - lastSaverPressAt > DOUBLE_PRESS_MS) saverPresses = 0;
  saverPresses += 1;
  lastSaverPressAt = now;
  if (saverPresses >= SAVER_PRESSES_TO_STOP) {
    log(`Screensaver stop press (${source})`);
    stopScreensaverInternal('screensaver-wake');
    return true;
  }
  scheduleSaverPressReset();
  log(`Screensaver press ${saverPresses}/${SAVER_PRESSES_TO_STOP} (${source})`);
  broadcastStatus();
  return true;
}

function onUnregistrationScreenSaverEvent(msg) {
  if (msg && msg.device && !isOurDeckMsg(msg)) return;
  const device = msg && msg.device ? String(msg.device) : '';
  const context = msg && typeof msg.context === 'string' ? msg.context : '';
  const current = device ? saverRegistration.get(device) : '';
  // A profile switch makes the plugin register again with a screensaver key
  // instead of the user's key. The host then sends this event with the old
  // context to the previous registrant, which is this plugin. Our newer
  // registration is already in place, so this notice is stale and does not
  // mean that another plugin took control. A real takeover reports the
  // context that is registered now.
  if (current && context && context !== current) {
    log('Ignored screen saver unregistration for an old key context');
    return;
  }
  saverBlocked = true;
  registeredDevices.clear();
  log('Host gave screen saver control to another plugin');
  if (screensaverActive) {
    stopScreensaverInternal('screensaver-unregistered');
  } else {
    refreshIdleTimer('unregistered');
    broadcastStatus();
  }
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
  if (newInstance) {
    paintOrSplash(newInstance);
    if (!screensaverActive && hasPlayableInstances()) {
      // The 15th key completed a full deck: replace the partial-deck plugin
      // icons on the earlier keys with the picture (still images have no tick).
      paintAll(currentFrameIndex);
    }
  }
  if (screensaverActive) registerSaverDevicesForActive();
  if (hasPlayableInstances()) {
    if (!runtimePaused && !playTimer && frameSet.frames.length > 1) startPlayback(false);
    else if (runtimePaused) paintAll(currentFrameIndex);
    if (screensaverActive && !saverTimer) scheduleSaverTick();
  } else {
    stopTimer();
    stopSaverTimer();
    // A full deck that drops to a partial deck returns to the plugin icon.
    if (!newInstance && phase === 'ready' && !displayOff && hasTriggerIconInstances()) {
      paintAll(currentFrameIndex);
    }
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
  if (sceneRecovery === 'pending') {
    const ctx = inst.context;
    if (recoveryAttempts > 0) {
      if (recoveryLooksRestored(ctx)) finishStartupRecovery('restored');
    } else if (recoveryOldContexts.has(ctx)) {
      finishStartupRecovery('stale');
    } else if (recoverySaverContexts.has(ctx) || (!recoverySaverContexts.size && !recoveryOldContexts.has(ctx))) {
      beginStartupRestore('screensaver scene keys');
    } else if (recoverySaverContexts.size) {
      finishStartupRecovery('restored');
    }
  } else if (sceneRecovery === 'failed' && recoveryOldContexts.has(inst.context)) {
    // A key from the saved user scene proves the marker was stale after an
    // unconfirmed startup check (for example the app sent keys slowly).
    log('Scene recovery: user scene key returned; marker cleared');
    sceneRecovery = '';
    clearRecoveryMarker('user scene key returned');
  }
  if (restorePending && restoreExpectedContexts.has(inst.context)) confirmRestore('user keys returned');
  updateTakeoverMarkerFromInstances();
  if (geometryTimer) { clearTimeout(geometryTimer); geometryTimer = null; }
  syncDeck(inst);
  if (screensaverActive) {
    registerSaverDevice(inst.device);
    const newDuringPending = takeoverState === 'pending' && !takeoverOldContexts.has(inst.context);
    const lateSwitch = takeoverState === 'unavailable' && takeoverOldGone && !takeoverOldContexts.has(inst.context);
    if (newDuringPending || lateSwitch) markDeckTakeoverActive('host switched');
    else scheduleTakeoverCheck();
  }
  resetIdle('key-appear');
  broadcastStatus();
}

function onWillDisappear(msg) {
  if (!msg.context) return;
  const context = String(msg.context);
  if (!instances.delete(context)) return;
  if ((takeoverState === 'pending' || takeoverState === 'unavailable') && takeoverOldContexts.has(context)) {
    takeoverOldGone = true;
  }
  syncDeck(null);
  resetIdle('key-remove');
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
      if (!msg.action || msg.action === TILE_UUID) {
        if (screensaverActive) {
          handleSaverPress('keyUp');
        } else {
          resetIdle('keyUp');
          const started = startScreensaver('deck');
          if (!started.ok) togglePause();
        }
      }
      break;
    case 'keyDown':
      if (screensaverActive) {
        if (displayOff) wakeDisplayFromOff('keyDown');
      } else {
        resetIdle('keyDown');
      }
      break;
    case 'keyDownCord':
      if (screensaverActive) {
        if (displayOff) wakeDisplayFromOff('keyDownCord');
      } else {
        resetIdle('keyDownCord');
      }
      break;
    case 'keyUpCord':
      if (screensaverActive) {
        if (isOurDeckMsg(msg)) handleSaverPress('keyUpCord');
      } else {
        resetIdle('keyUpCord');
      }
      break;
    case 'stopBackground':
      if (screensaverActive) {
        if (isOurDeckMsg(msg)) handleSaverPress('stopBackground');
      } else {
        resetIdle('stopBackground');
      }
      break;
    case 'unRegistrationScreenSaverEvent':
      onUnregistrationScreenSaverEvent(msg);
      break;
    case 'lockScreen':
      break;
    case 'unLockScreen':
      resetIdle('unlock-screen');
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
      if (msg.device) registeredDevices.delete(String(msg.device));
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
      if (!screensaverActive) resetIdle('system-wake');
      if (frameSet && phase === 'ready' && !runtimePaused && !displayOff) {
        frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
        scheduleTick();
      }
      if (screensaverActive && !displayOff && phase === 'ready' && frameSet) {
        saverDueAt = Date.now() + saverIntervalMs(currentSaverItem());
        scheduleSaverTick();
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
  stopSaverTimer();
  stopIdleTimer();
  stopScreenOffTimer();
  clearRecoveryTimers();
  abortBackupJob('shutdown');
  wakeFadeToken += 1;
  clearFadeState();
  resetSaverPressState();
  // Restore the user's profile if a takeover is still active or its restore
  // was not confirmed yet. Flush the socket before exit so the frame is sent.
  const restoreIds = new Set();
  if (screensaverActive && (takeoverState === 'pending' || takeoverState === 'active')) {
    for (const device of takeoverDevices) restoreIds.add(device);
  }
  if (restorePending) {
    for (const device of restoreDevices) restoreIds.add(device);
  }
  let restoreSent = false;
  for (const device of restoreIds) {
    if (sendProfileSwitch(device, '')) restoreSent = true;
  }
  if (restoreSent) log(`Screensaver profile restore requested on shutdown for ${[...restoreIds].join(', ')}`);
  clearTakeoverState();
  clearRestoreState();
  if (geometryTimer) clearTimeout(geometryTimer);
  if (buildHandle) buildHandle.cancelled = true;
  const exitNow = () => setTimeout(() => process.exit(0), 0);
  if (ws) {
    if (restoreSent) ws.closeAfterFlush(250, exitNow);
    else {
      try { ws.close(); } catch (_) { /* ignore */ }
      exitNow();
    }
  } else {
    exitNow();
  }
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
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
  } catch (err) {
    log('Could not create data folder:', err.message);
  }
  if (diskUpgraded) {
    saveDiskState(state);
    diskUpgraded = false;
  }
  cleanupStaleBackupFiles();
  lastActivityAt = Date.now();
  pruneGifs(state.gifId);
  recoveryMarker = readRecoveryMarker();
  if (recoveryMarker) {
    createStartupRecovery(recoveryMarker);
  } else if (state.saver.running) {
    const first = pickStartSaverIndex();
    if (first >= 0) {
      screensaverActive = true;
      saverIndex = first;
      if (state.saver.shuffle) resetShuffleQueue(first);
      resetScreenOffState();
      saverActivityAt = Date.now();
    } else {
      state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
      saveDiskState(state);
    }
  }
  pruneMedia();

  ws = new WSClient(PORT, '127.0.0.1', {
    onOpen: () => {
      connected = true;
      ws.send(JSON.stringify({ event: REGISTER_EVENT, uuid: PLUGIN_UUID }));
      ws.send(JSON.stringify({ event: 'getGlobalSettings', context: PLUGIN_UUID }));
      const savedLabel = screensaverActive
        ? `screensaver (${state.saver.items.length} playlist ${state.saver.items.length === 1 ? 'item' : 'items'})`
        : (state.gifId ? state.gifName : DEMO_NAME);
      log(`Connected on port ${PORT} as ${PLUGIN_UUID}; saved state: ${savedLabel}`);
      if (!startupStarted) {
        startupStarted = true;
        void rebuild('startup');
        if (recoveryMarker && sceneRecovery === 'pending') startStartupRecoveryWatch();
      }
    },
    onMessage,
    onError: (err) => log('WebSocket error:', err && err.message ? err.message : err),
    onClose: () => shutdown(),
  });
  ws.connect();

  const uploadGuard = setInterval(() => {
    if (upload && Date.now() - upload.startedAt > STALE_UPLOAD_MS) {
      abortUpload('The upload timed out. Try again.');
    }
    if (backupJob && !backupJob.finalizing && Date.now() - (backupJob.lastAt || backupJob.startedAt) > STALE_UPLOAD_MS) {
      abortBackupJob('timed out');
    }
  }, 30000);
  if (uploadGuard.unref) uploadGuard.unref();
}

start();
