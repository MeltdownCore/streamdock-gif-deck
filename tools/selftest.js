#!/usr/bin/env node
'use strict';

/*
 * GIF Deck self-test.
 *
 * 1. Unit checks for the PNG writer and the GIF engine (including disposal
 *    handling for frames that rely on GIF compositing).
 * 2. Runs the bundled plugin against a local mock Stream Controller host and
 *    checks the real WebSocket protocol: registration, 15-key playback, info
 *    slot isolation, pause/resume, options, chunked upload, failed upload,
 *    persistence across restart, demo switch, and clean shutdown.
 *
 * The mock host is test code only. It is not used by the plugin at runtime.
 */

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BUILT_PLUGIN = path.join(ROOT, 'com.freebuff.streamdock.gifdeck.sdPlugin');
const TILE_UUID = 'com.freebuff.streamdock.gifdeck.tile';
const PLUGIN_UUID = 'com.freebuff.streamdock.gifdeck';
const PI_UUID_CONTEXT = 'pi-uuid-test';
const PI_ACTION_RUN1 = 'pi-action-run1';
const PI_ACTION_RUN2 = 'pi-action-run2';
const PI_ACTION_REOPEN = 'pi-action-reopen';
const CHUNK_SIZE = 48 * 1024;
const SAVER_TEST_MS = 1500;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PLUGIN_ICON_URL = 'data:image/png;base64,' + fs.readFileSync(path.join(BUILT_PLUGIN, 'static', 'key-icon.png')).toString('base64');
const isIconImage = (m) => m.event === 'setImage' && m.payload && m.payload.image === PLUGIN_ICON_URL;

let checkCount = 0;
let stepCount = 0;

function check(cond, message) {
  if (!cond) throw new Error('Check failed: ' + message);
  checkCount++;
}
function eq(actual, expected, message) {
  if (actual !== expected) {
    throw new Error(`Check failed: ${message} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
  }
  checkCount++;
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function step(name, fn) {
  stepCount++;
  const started = Date.now();
  process.stdout.write(`[${String(stepCount).padStart(2, '0')}] ${name} ... `);
  await fn();
  console.log(`ok (${Date.now() - started} ms)`);
}
async function waitUntil(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = fn();
    if (value) return value;
    await sleep(25);
  }
  throw new Error('Timed out waiting for ' + (label || 'condition'));
}

// ---------------------------------------------------------------------------
// PNG helpers
// ---------------------------------------------------------------------------
function decodeDataUrlPng(url) {
  check(typeof url === 'string' && url.startsWith('data:image/png;base64,'), 'image is a PNG data URL');
  const buf = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');
  check(buf.length > 33 && buf.subarray(0, 8).equals(PNG_SIG), 'PNG signature is valid');
  check(buf.subarray(12, 16).toString('ascii') === 'IHDR', 'PNG starts with IHDR');
  return { buf, width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function meanDataUrlRgb(url) {
  const png = require('pngjs').PNG.sync.read(decodeDataUrlPng(url).buf);
  let sum = 0;
  for (let i = 0; i < png.data.length; i += 4) sum += png.data[i] + png.data[i + 1] + png.data[i + 2];
  return sum / ((png.data.length / 4) * 3);
}

// Decode the plugin's own RGB PNG output (filter 0 rows) for pixel checks.
function decodePngRgb(png) {
  let off = 8;
  const idat = [];
  let width = 0, height = 0, colorType = -1;
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString('ascii');
    const data = png.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    }
    if (type === 'IDAT') idat.push(data);
    off += 12 + len;
  }
  check(colorType === 2, 'PNG is RGB truecolor without alpha');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * 3;
  const out = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const src = y * (stride + 1);
    check(raw[src] === 0, 'PNG row filter is none');
    raw.copy(out, y * stride, src + 1, src + 1 + stride);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tiny RFC 6455 server for the mock host (accepts one plugin connection)
// ---------------------------------------------------------------------------
function encodeServerFrame(payload, opcode = 0x1) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  let header;
  if (data.length < 126) {
    header = Buffer.alloc(2);
    header[1] = data.length;
  } else if (data.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(data.length, 6);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, data]);
}

class MockHost {
  constructor() {
    this.log = [];
    this.waiters = [];
    this.socket = null;
    this.server = null;
    this.port = 0;
    this.protocolError = null;
    this.connections = 0;
    // Real host behavior: PI panels open and close with propertyInspectorDidAppear
    // / propertyInspectorDidDisappear, and each event carries the action-instance
    // context. sendToPropertyInspector messages are only delivered when their
    // context is an active PI action context. Anything else is recorded as a
    // routing error and dropped, like the real app does.
    this.activePiActionContexts = new Set();
    this.piRoutingErrors = [];
    // Profile switch simulation: the plugin asks the host to switch to its
    // bundled "GIF Deck Screensaver" profile and to restore the user profile.
    this.profileInstalled = true;
    this.takeoverProfileName = 'GIF Deck Screensaver';
    this.userAppearances = new Map();
    this.activeProfileTag = null;
    this.switchDelayMs = 0;
    this.ignoreRestoreCount = 0;
    // Saved scene and page, like the host's profile state map. The host saves
    // these before it switches to the plugin profile and restores them when
    // the plugin sends a switch with an empty profile name.
    this.userProfileTag = 'user-scene';
    this.userPage = 0;
    this.savedState = null;
    this.restoredState = null;
    this.sentLog = [];
    // Real host rule: one screensaver registration per device. A registration
    // from a different context replaces the old one and the host sends
    // unRegistrationScreenSaverEvent with the old context to the previous
    // registrant's plugin. Tests run one plugin, so the notice comes back to it.
    this.saverRegistrations = new Map();
  }

  openPi(actionContext) {
    this.activePiActionContexts.add(actionContext);
    this.send({
      event: 'propertyInspectorDidAppear',
      action: TILE_UUID,
      context: actionContext,
      device: 'CN001V3Device',
    });
  }

  closePi(actionContext) {
    this.activePiActionContexts.delete(actionContext);
    this.send({
      event: 'propertyInspectorDidDisappear',
      action: TILE_UUID,
      context: actionContext,
      device: 'CN001V3Device',
    });
  }

  start() {
    return new Promise((resolve, reject) => {
      this.server = http.createServer((req, res) => {
        res.writeHead(426, { 'Content-Type': 'text/plain' });
        res.end('WebSocket upgrade required');
      });
      this.server.on('error', reject);
      this.server.on('upgrade', (req, socket) => this.handleUpgrade(req, socket));
      this.server.listen(0, '127.0.0.1', () => {
        this.port = this.server.address().port;
        resolve(this.port);
      });
    });
  }

  handleUpgrade(req, socket) {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    socket.setNoDelay(true);
    if (this.socket && this.socket !== socket) {
      try { this.socket.removeAllListeners('data'); this.socket.destroy(); } catch (_) { /* ignore */ }
    }
    this.socket = socket;
    this.connections++;
    const state = { buffer: Buffer.alloc(0), fragments: [], fragmentOpcode: 0 };
    socket.on('data', (chunk) => {
      state.buffer = state.buffer.length ? Buffer.concat([state.buffer, chunk]) : chunk;
      this.consume(socket, state);
    });
    socket.on('error', () => { /* plugin exited or test closed the socket */ });
    socket.on('close', () => {
      if (this.socket === socket) this.socket = null;
    });
  }

  consume(socket, state) {
    try {
      while (state.buffer.length >= 2) {
        const b0 = state.buffer[0];
        const b1 = state.buffer[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (state.buffer.length < 4) return;
          len = state.buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (state.buffer.length < 10) return;
          const high = state.buffer.readUInt32BE(2);
          const low = state.buffer.readUInt32BE(6);
          if (high !== 0) throw new Error('MockHost: frame too large');
          len = low;
          offset = 10;
        }
        if (!masked) throw new Error('MockHost: client frame must be masked');
        if (state.buffer.length < offset + 4 + len) return;
        const mask = state.buffer.subarray(offset, offset + 4);
        offset += 4;
        const payload = Buffer.from(state.buffer.subarray(offset, offset + len));
        state.buffer = state.buffer.subarray(offset + len);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

        if (opcode === 0x8) {
          try { socket.end(); } catch (_) { /* ignore */ }
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeServerFrame(payload, 0xa));
          continue;
        }
        if (opcode === 0xa) continue;
        if (opcode === 0x1 || opcode === 0x2) {
          state.fragmentOpcode = opcode;
          state.fragments = fin ? [] : [payload];
          if (fin && opcode === 0x1) this.onText(payload.toString('utf8'));
          continue;
        }
        if (opcode === 0x0 && state.fragmentOpcode) {
          state.fragments.push(payload);
          if (fin) {
            const full = Buffer.concat(state.fragments);
            const op = state.fragmentOpcode;
            state.fragments = [];
            state.fragmentOpcode = 0;
            if (op === 0x1) this.onText(full.toString('utf8'));
          }
        }
      }
    } catch (err) {
      this.protocolError = String(err && err.message ? err.message : err);
      try { socket.destroy(); } catch (_) { /* ignore */ }
    }
  }

  onText(text) {
    let msg;
    try { msg = JSON.parse(text); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'sendToPropertyInspector' && !this.activePiActionContexts.has(msg.context)) {
      this.piRoutingErrors.push(
        `type=${msg.payload && msg.payload.type || '?'} context=${JSON.stringify(msg.context)} ` +
        `active=[${[...this.activePiActionContexts].join(', ')}]`
      );
      return;
    }
    msg._index = this.log.length;
    msg._at = Date.now();
    this.log.push(msg);
    if (msg.event === 'registrationScreenSaverEvent') this.handleSaverRegistration(msg);
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i];
      if (msg._index < w.from) continue;
      let matched = false;
      try { matched = !!w.predicate(msg); } catch (_) { matched = false; }
      if (matched) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      }
    }
    if (msg.event === 'switchToProfile') {
      const run = () => {
        try { this.handleProfileSwitch(msg); } catch (_) { /* socket closed */ }
      };
      // Delay only the switch to the plugin profile; restoring the user's
      // profile is immediate, as in the late-switch test.
      const switchingToPlugin = !!(msg.payload && msg.payload.profile);
      if (this.switchDelayMs > 0 && switchingToPlugin) setTimeout(run, this.switchDelayMs);
      else setImmediate(run);
    }
  }

  handleSaverRegistration(msg) {
    if (!msg.device) return;
    const device = String(msg.device);
    const context = typeof msg.context === 'string' ? msg.context : '';
    const prev = this.saverRegistrations.get(device);
    if (prev && prev.context && prev.context !== context) {
      this.send({ event: 'unRegistrationScreenSaverEvent', action: TILE_UUID, context: prev.context, device });
    }
    this.saverRegistrations.set(device, { context });
  }

  handleProfileSwitch(msg) {
    const profile = msg.payload && typeof msg.payload.profile === 'string' ? msg.payload.profile : '';
    const device = String(msg.device || 'CN001V3Device');
    if (profile === this.takeoverProfileName) {
      if (!this.profileInstalled || this.activeProfileTag) return;
      this.savedState = { profile: this.userProfileTag, page: this.userPage };
      this.restoredState = null;
      for (const m of this.userAppearances.values()) {
        this.send({ event: 'willDisappear', action: m.action, context: m.context, device: m.device, payload: { settings: {} } });
      }
      this.activeProfileTag = 'saverdeck';
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 5; col++) {
          this.send({
            event: 'willAppear', action: TILE_UUID, context: `saverdeck-key-${col}-${row}`, device,
            payload: { controller: 'Keypad', coordinates: { column: col, row }, settings: {}, isInMultiAction: false },
          });
        }
      }
      return;
    }
    if (!profile) {
      if (!this.activeProfileTag) return;
      if (this.ignoreRestoreCount > 0) {
        this.ignoreRestoreCount -= 1;
        return;
      }
      const tag = this.activeProfileTag;
      this.activeProfileTag = null;
      const saved = this.savedState || { profile: this.userProfileTag, page: this.userPage };
      this.restoredState = { profile: saved.profile, page: saved.page };
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 5; col++) {
          this.send({ event: 'willDisappear', action: TILE_UUID, context: `${tag}-key-${col}-${row}`, device, payload: { settings: {} } });
        }
      }
      for (const m of this.userAppearances.values()) this.send(m);
    }
  }

  waitFor(predicate, label, from = 0, timeoutMs = 10000) {
    for (let i = Math.max(0, from); i < this.log.length; i++) {
      if (predicate(this.log[i])) return Promise.resolve(this.log[i]);
    }
    return new Promise((resolve, reject) => {
      const waiter = { predicate, from, resolve, reject, timer: null };
      waiter.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new Error('Timed out waiting for ' + (label || 'plugin message')));
      }, timeoutMs);
      this.waiters.push(waiter);
    });
  }

  async waitForStatus(predicate, label, from = 0, timeoutMs = 20000) {
    const msg = await this.waitFor(
      (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'status' && predicate(m.payload),
      label || 'status',
      from,
      timeoutMs
    );
    return msg.payload;
  }

  send(msg) {
    if (!this.socket || this.socket.destroyed) throw new Error('MockHost socket is not connected');
    this.sentLog.push(msg);
    this.socket.write(encodeServerFrame(JSON.stringify(msg)));
  }

  sendToPlugin(payload) {
    // The PI sends its own UUID as the context. Replies must not reuse it.
    this.send({ event: 'sendToPlugin', action: TILE_UUID, context: PI_UUID_CONTEXT, payload });
  }

  sendGlobalSettings(settings) {
    this.send({ event: 'didReceiveGlobalSettings', payload: { settings } });
  }

  async stop() {
    if (this.socket) {
      try { this.socket.destroy(); } catch (_) { /* ignore */ }
      this.socket = null;
    }
    for (const w of this.waiters) clearTimeout(w.timer);
    this.waiters = [];
    if (this.server) {
      await new Promise((resolve) => this.server.close(() => resolve()));
      this.server = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Unit tests: PNG writer + GIF engine
// ---------------------------------------------------------------------------
function testPngEncoder() {
  const { encodePngRgb, crc32 } = require('../src/plugin/png.js');
  const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]);
  const png = encodePngRgb(2, 2, rgb, 6);
  check(png.subarray(0, 8).equals(PNG_SIG), 'PNG signature');
  eq(png.readUInt32BE(16), 2, 'PNG width');
  eq(png.readUInt32BE(20), 2, 'PNG height');
  let off = 8;
  const idat = [];
  let sawEnd = false;
  const types = [];
  while (off < png.length) {
    const len = png.readUInt32BE(off);
    const type = png.subarray(off + 4, off + 8).toString('ascii');
    const data = png.subarray(off + 8, off + 8 + len);
    const crc = png.readUInt32BE(off + 8 + len);
    check(crc === crc32(png.subarray(off + 4, off + 8 + len)), `PNG chunk ${type} CRC`);
    types.push(type);
    if (type === 'IDAT') idat.push(data);
    if (type === 'IEND') sawEnd = true;
    off += 12 + len;
  }
  check(sawEnd && off === png.length, 'PNG chunk layout');
  check(types.join(',') === 'IHDR,IDAT,IEND', 'PNG chunk order');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const expected = Buffer.from([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 255, 255, 0]);
  check(raw.equals(expected), 'PNG scanlines round-trip');
}

function makeGif({ width, height, palette, frames, loop = 0 }) {
  const { GifWriter } = require('omggif');
  const buf = Buffer.alloc(2 * 1024 * 1024);
  const gw = new GifWriter(buf, width, height, { palette, loop });
  for (const fr of frames) {
    const opts = {
      delay: fr.delay === undefined ? 10 : fr.delay,
      disposal: fr.disposal || 0,
    };
    if (fr.transparent !== undefined) opts.transparent = fr.transparent;
    gw.addFrame(fr.x || 0, fr.y || 0, fr.w || width, fr.h || height, fr.pixels, opts);
  }
  return Buffer.from(buf.subarray(0, gw.end()));
}

async function testGifEngine() {
  const engine = require('../src/plugin/gif-engine.js');
  const { GifReader } = require('omggif');
  const {
    GifError, normalizeDelay, speedDelay, inspectGif, iterateCompositeFrames, buildFrames,
  } = engine;

  eq(normalizeDelay(0), 100, 'delay 0 normalized to 100 ms');
  eq(normalizeDelay(1), 100, 'delay 1 cs normalized to 100 ms');
  eq(normalizeDelay(2), 33, 'delay 2 cs clamped to min delay');
  eq(normalizeDelay(5), 50, 'delay 5 cs');
  eq(normalizeDelay(10), 100, 'delay 10 cs');
  eq(speedDelay(100, 2), 50, 'speed 2 halves delay');
  eq(speedDelay(100, 0.5), 200, 'speed 0.5 doubles delay');
  eq(speedDelay(40, 2), 33, 'speed clamp to min delay');

  let threw = false;
  try { inspectGif(Buffer.from('not a gif at all')); } catch (err) { threw = err instanceof GifError && err.code === 'not_gif'; }
  check(threw, 'inspectGif rejects a non-GIF');
  threw = false;
  try { inspectGif(Buffer.alloc(0)); } catch (err) { threw = err instanceof GifError && err.code === 'empty'; }
  check(threw, 'inspectGif rejects an empty buffer');

  const palette = [0x000000, 0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xffffff, 0x00ffff, 0xff00ff];
  const px = (buf, x, y) => Array.from(buf.subarray((y * 4 + x) * 4, (y * 4 + x) * 4 + 4)).join(',');

  // Disposal 2: the previous frame's rectangle must clear before the next frame.
  const gif2 = makeGif({
    width: 4, height: 4, palette,
    frames: [
      { pixels: Buffer.alloc(16, 1), delay: 10, disposal: 2 },
      { x: 0, y: 0, w: 2, h: 2, pixels: Buffer.alloc(4, 2), delay: 10 },
    ],
  });
  const comp2 = [];
  for await (const c of iterateCompositeFrames(new GifReader(gif2), 4, 4)) comp2.push(Buffer.from(c.canvas));
  eq(comp2.length, 2, 'disposal 2 frame count');
  eq(px(comp2[0], 3, 3), '255,0,0,255', 'frame 0 full red');
  eq(px(comp2[1], 0, 0), '0,255,0,255', 'frame 1 green quadrant');
  eq(px(comp2[1], 3, 3), '0,0,0,0', 'frame 1 cleared background elsewhere');

  // Disposal 3: restore to the canvas before the disposed frame was drawn.
  const gif3 = makeGif({
    width: 4, height: 4, palette,
    frames: [
      { pixels: Buffer.alloc(16, 1), delay: 10, disposal: 1 },
      { x: 0, y: 0, w: 2, h: 2, pixels: Buffer.alloc(4, 2), delay: 10, disposal: 3 },
      { x: 3, y: 3, w: 1, h: 1, pixels: Buffer.from([4]), delay: 10 },
    ],
  });
  const comp3 = [];
  for await (const c of iterateCompositeFrames(new GifReader(gif3), 4, 4)) comp3.push(Buffer.from(c.canvas));
  eq(comp3.length, 3, 'disposal 3 frame count');
  eq(px(comp3[1], 0, 0), '0,255,0,255', 'frame 1 green quadrant');
  eq(px(comp3[1], 3, 3), '255,0,0,255', 'frame 1 keeps red behind it');
  eq(px(comp3[2], 0, 0), '255,0,0,255', 'frame 2 restored red after disposal 3');
  eq(px(comp3[2], 3, 3), '255,255,0,255', 'frame 2 drew its pixel');

  // Fully transparent pixels render as opaque black RGB in the key tiles.
  const transparent = makeGif({
    width: 4, height: 4, palette,
    frames: [{ pixels: Buffer.alloc(16, 0), delay: 10, transparent: 0, disposal: 2 }],
  });
  const builtTransparent = await buildFrames(transparent, { fit: 'fill', gaps: false }, { cols: 5, rows: 3, tileSize: 48 }, {});
  eq(builtTransparent.frames.length, 1, 'transparent GIF frame count');
  eq(new Set(builtTransparent.frames[0].tiles).size, 1, 'fully transparent GIF yields identical tiles');
  const transparentPng = decodeDataUrlPng(builtTransparent.frames[0].tiles[0]);
  const transparentRgb = decodePngRgb(transparentPng.buf);
  eq(transparentRgb.length, 48 * 48 * 3, 'transparent tile decoded size');
  check(transparentRgb.every((v) => v === 0), 'transparent pixels become black RGB');

  // 5x3 build: geometry, frame count, delay normalization, PNG size.
  const solidGif = makeGif({
    width: 6, height: 4, palette,
    frames: [{ pixels: Buffer.alloc(24, 1), delay: 5 }],
  });
  const built = await buildFrames(solidGif, { fit: 'fill', gaps: true, speed: 1 }, { cols: 5, rows: 3, tileSize: 96 }, {});
  eq(built.panel.cols, 5, 'panel cols');
  eq(built.panel.rows, 3, 'panel rows');
  eq(built.panel.tileSize, 96, 'panel tile size');
  eq(built.panel.panelW, Math.round(4 * 96 * (1 + 56 / 144) + 96), 'panel width');
  eq(built.panel.panelH, Math.round(2 * 96 * (1 + 56 / 144) + 96), 'panel height');
  eq(built.panel.tiles.length, 15, 'panel has 15 tiles');
  eq(built.frames.length, 1, 'frame count');
  eq(built.frames[0].tiles.length, 15, '15 tile images per frame');
  eq(built.durationMs, 50, 'normalized duration');
  for (const url of built.frames[0].tiles) {
    const png = decodeDataUrlPng(url);
    check(png.width === 96 && png.height === 96, 'tile PNG is 96x96');
  }
  eq(new Set(built.frames[0].tiles).size, 1, 'solid color GIF yields identical tiles');
  check(!built.frames[0].panelImage, 'normal builds skip the full-panel image');

  // Optional full-panel image for the host background layer.
  const withPanel = await buildFrames(solidGif, { fit: 'fill', gaps: true, speed: 1 }, { cols: 5, rows: 3, tileSize: 96 }, {}, { panelImage: true });
  const panelImage = withPanel.frames[0].panelImage;
  check(typeof panelImage === 'string' && panelImage.startsWith('data:image/png;base64,'), 'panel image is a PNG data URL');
  const panelPng = decodeDataUrlPng(panelImage);
  eq(panelPng.width, withPanel.panel.panelW, 'panel image width matches the panel');
  eq(panelPng.height, withPanel.panel.panelH, 'panel image height matches the panel');
  const panelRgb = decodePngRgb(panelPng.buf);
  const panelPx = (x, y) => [panelRgb[(y * panelPng.width + x) * 3], panelRgb[(y * panelPng.width + x) * 3 + 1], panelRgb[(y * panelPng.width + x) * 3 + 2]].join(',');
  eq(panelPx(5, 5), '255,0,0', 'panel image holds the tile picture at the top-left');
  eq(panelPx(96 + 16, 16), '0,0,0', 'panel image keeps the key gaps black');
  check(withPanel.cacheBytes > built.cacheBytes, 'panel image is counted in the cache size');

  // Cancellation stops a build.
  threw = false;
  try {
    await buildFrames(solidGif, { fit: 'fill', gaps: true }, { cols: 5, rows: 3, tileSize: 96 }, { isCancelled: () => true });
  } catch (err) {
    threw = !!(err && (err.cancelled === true || err.name === 'CancelledError'));
  }
  check(threw, 'cancelled build rejects with CancelledError');
}

async function testImageEngine() {
  const { PNG } = require('pngjs');
  const jpeg = require('jpeg-js');
  const { detectMediaFormat, inspectImage, buildStillFrames } = require('../src/plugin/image-engine.js');
  const { LIMITS } = require('../src/plugin/gif-engine.js');

  // Format detection from magic bytes.
  eq(detectMediaFormat(Buffer.alloc(0)), '', 'empty buffer has no media format');
  eq(detectMediaFormat(Buffer.from('just some text')), '', 'text is not a media format');
  eq(detectMediaFormat(Buffer.from('GIF89a')), 'gif', 'GIF magic detected');
  eq(detectMediaFormat(PNG_SIG), 'png', 'PNG magic detected');
  eq(detectMediaFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'jpeg', 'JPEG magic detected');

  // PNG decode (RGBA, including alpha).
  const png = new PNG({ width: 6, height: 4 });
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 6; x++) {
      const o = (y * 6 + x) * 4;
      png.data[o] = 255; png.data[o + 1] = 0; png.data[o + 2] = 0; png.data[o + 3] = x === 5 ? 128 : 255;
    }
  }
  const pngBuf = PNG.sync.write(png);
  let info = inspectImage(pngBuf);
  eq(info.format, 'png', 'PNG format');
  eq(info.width, 6, 'PNG width');
  eq(info.height, 4, 'PNG height');
  eq(info.bytes, pngBuf.length, 'PNG byte size');
  eq(info.data.length, 6 * 4 * 4, 'PNG RGBA data length');
  eq(Array.from(info.data.subarray(0, 4)).join(','), '255,0,0,255', 'PNG opaque pixel');
  eq(info.data[((0 * 6 + 5) * 4) + 3], 128, 'PNG alpha channel kept');

  // RGB PNG written without alpha.
  const rgbPng = PNG.sync.write(png, { colorType: 2, inputHasAlpha: true });
  info = inspectImage(rgbPng);
  eq(info.format, 'png', 'RGB PNG format');
  eq(Array.from(info.data.subarray(0, 4)).join(','), '255,0,0,255', 'RGB PNG decodes to opaque RGBA');

  // JPEG decode (baseline encoder from jpeg-js).
  const jw = 16, jh = 8;
  const rawJpeg = Buffer.alloc(jw * jh * 4);
  for (let i = 0; i < jw * jh; i++) {
    rawJpeg[i * 4] = 0; rawJpeg[i * 4 + 1] = 255; rawJpeg[i * 4 + 2] = 0; rawJpeg[i * 4 + 3] = 255;
  }
  const jpegBuf = jpeg.encode({ data: rawJpeg, width: jw, height: jh }, 90).data;
  eq(detectMediaFormat(jpegBuf), 'jpeg', 'JPEG encoded buffer detected');
  info = inspectImage(jpegBuf);
  eq(info.format, 'jpeg', 'JPEG format');
  eq(info.width, jw, 'JPEG width');
  eq(info.height, jh, 'JPEG height');
  eq(info.data.length, jw * jh * 4, 'JPEG RGBA data length');
  check(info.data[1] > 200 && info.data[0] < 40 && info.data[2] < 40, 'JPEG decodes to green pixels');
  eq(info.bytes, jpegBuf.length, 'JPEG byte size');

  // Limits and errors.
  const expectErr = (fn, code, re, label) => {
    let err = null;
    try { fn(); } catch (e) { err = e; }
    check(!!err && err.code === code && re.test(err.message || ''), label + ' (' + (err && err.message) + ')');
  };
  expectErr(() => inspectImage(Buffer.alloc(0)), 'empty', /empty/, 'empty image rejected');
  expectErr(() => inspectImage(Buffer.from('plain text')), 'not_image', /not a PNG or JPEG/, 'text image rejected');
  const badPng = Buffer.concat([PNG_SIG, Buffer.from('garbage-not-a-png')]);
  expectErr(() => inspectImage(badPng), 'corrupt', /PNG image is damaged/, 'corrupt PNG rejected');
  const badJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x02, 0x00, 0x00]);
  expectErr(() => inspectImage(badJpeg), 'corrupt', /JPEG image is damaged/, 'corrupt JPEG rejected');
  const hugeHeader = Buffer.alloc(33);
  PNG_SIG.copy(hugeHeader, 0);
  hugeHeader.writeUInt32BE(13, 8); hugeHeader.write('IHDR', 12, 'ascii');
  hugeHeader.writeUInt32BE(3000, 16); hugeHeader.writeUInt32BE(10, 20);
  expectErr(() => inspectImage(hugeHeader), 'too_big', /2048/, 'oversized PNG rejected from IHDR');
  const overBytes = Buffer.alloc(LIMITS.maxSourceBytes + 1);
  PNG_SIG.copy(overBytes, 0);
  expectErr(() => inspectImage(overBytes), 'too_large', /32 MB/, 'oversized image bytes rejected');

  // Still-frame layout uses the same panel sampler as GIF frames.
  for (let i = 0; i < 6 * 4; i++) png.data[i * 4 + 3] = 255; // fully opaque fixture
  const red = inspectImage(PNG.sync.write(png));
  const still = buildStillFrames(red, { fit: 'fill', gaps: true, speed: 1 }, { cols: 5, rows: 3, tileSize: 48 });
  eq(still.kind, 'image', 'still kind');
  eq(still.format, 'png', 'still format');
  eq(still.width, 6, 'still width');
  eq(still.height, 4, 'still height');
  eq(still.frames.length, 1, 'still has one frame');
  eq(still.frames[0].tiles.length, 15, 'still gives 15 tiles');
  eq(still.frames[0].delayMs, 0, 'still frame delay is 0');
  eq(still.durationMs, 0, 'still duration is 0');
  eq(still.panel.cols, 5, 'still panel cols');
  eq(still.panel.rows, 3, 'still panel rows');
  check(still.cacheBytes > 0 && still.cacheBytes <= LIMITS.maxCacheBytes, 'still cache size is recorded');
  const tilePng = decodeDataUrlPng(still.frames[0].tiles[0]);
  check(tilePng.width === 48 && tilePng.height === 48, 'still tile is 48x48');
  eq(new Set(still.frames[0].tiles).size, 1, 'solid image yields identical tiles');
  const rgb = decodePngRgb(tilePng.buf);
  eq(Array.from(rgb.subarray(0, 3)).join(','), '255,0,0', 'still tile pixel is red');
  check(!still.frames[0].panelImage, 'normal still builds skip the full-panel image');
  const stillBg = buildStillFrames(red, { fit: 'fill', gaps: true, speed: 1 }, { cols: 5, rows: 3, tileSize: 48 }, { panelImage: true });
  const stillPanel = decodeDataUrlPng(stillBg.frames[0].panelImage);
  eq(stillPanel.width, stillBg.panel.panelW, 'still panel image width matches the panel');
  eq(stillPanel.height, stillBg.panel.panelH, 'still panel image height matches the panel');
  check(stillBg.cacheBytes > still.cacheBytes, 'still panel image is counted in the cache size');

  // Fit mode adds black bars around a wide image.
  const wideData = Buffer.alloc(8 * 2 * 4, 255);
  const wide = buildStillFrames(
    { format: 'png', width: 8, height: 2, data: wideData, bytes: 123 },
    { fit: 'fit', gaps: false, speed: 1 },
    { cols: 5, rows: 3, tileSize: 48 }
  );
  eq(wide.durationMs, 0, 'wide still duration');
  eq(wide.sourceBytes, 123, 'source bytes kept');
  const fitRgb = decodePngRgb(decodeDataUrlPng(wide.frames[0].tiles[0]).buf);
  check(fitRgb[0] === 0 && fitRgb[1] === 0 && fitRgb[2] === 0, 'fit mode adds black bars for wide images');
  const fill = buildStillFrames(
    { format: 'png', width: 8, height: 2, data: wideData, bytes: 123 },
    { fit: 'fill', gaps: false, speed: 1 },
    { cols: 5, rows: 3, tileSize: 48 }
  );
  const fillRgb = decodePngRgb(decodeDataUrlPng(fill.frames[0].tiles[0]).buf);
  check(fillRgb[0] > 200 && fillRgb[1] > 200 && fillRgb[2] > 200, 'fill mode crops to white image content');
}

async function testPiClientErrors() {
  const vm = require('vm');
  const source = fs.readFileSync(path.join(ROOT, 'src', 'propertyInspector', 'pi.js'), 'utf8');
  function makeElement() {
    const classes = new Set();
    return {
      style: {}, disabled: false, checked: false, value: '', textContent: '', innerHTML: '',
      title: '', tabIndex: 0, files: null, className: '', children: [], parentNode: null,
      classList: {
        add(...names) { names.forEach((n) => classes.add(n)); },
        remove(...names) { names.forEach((n) => classes.delete(n)); },
        toggle(name, force) {
          const on = force === undefined ? !classes.has(name) : !!force;
          if (on) classes.add(name); else classes.delete(name);
          return on;
        },
        contains(name) { return classes.has(name); },
      },
      setAttribute(name, value) { this['attr_' + name] = String(value); },
      getAttribute(name) { return this['attr_' + name]; },
      addEventListener(type, fn) { (this._listeners || (this._listeners = {}))[type] = fn; },
      appendChild(child) { this.children.push(child); child.parentNode = this; },
      removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null; },
      contains(other) {
        let node = other;
        while (node) { if (node === this) return true; node = node.parentNode; }
        return false;
      },
      click() { this._clicked = true; document.__lastClicked = this; },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
      querySelectorAll() { return []; },
    };
  }
  const elements = new Map();
  const document = {
    activeElement: null,
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, makeElement());
      return elements.get(id);
    },
    createElement() { return makeElement(); },
    createTextNode(text) { return { textContent: String(text) }; },
    body: makeElement(),
  };
  const context = vm.createContext({
    document,
    window: {},
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    btoa: (s) => Buffer.from(String(s), 'binary').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    Blob: class { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } },
    URL: {
      createObjectURL: (blob) => { document.__lastBlob = blob; return 'blob:test'; },
      revokeObjectURL: () => {},
    },
  });
  vm.runInContext(source, context, { filename: 'pi.js' });
  const result = await vm.runInContext(`(async () => {
    window.__sent = [];
    ws = { readyState: 1, closed: false, send: function (text) { window.__sent.push(JSON.parse(text)); } };
    pendingWait = null; localUpload = null; demoBusy = false; latestStatus = null;
    message = { text: '', kind: 'info', source: '', sticky: false, timer: null };
    const out = {};
    // 1. An error reply settles uploadStart at once with the real message.
    localUpload = { phase: 'uploading', sent: 0, total: 10, target: 'playlist', fileIndex: 0, fileCount: 1 };
    let p = requestWait({ type: 'uploadStart', uploadId: 'u1', name: 'Full.png', size: 10, target: 'playlist' }, 'uploadReady', 'u1', 400);
    dispatchPluginPayload({ type: 'error', message: 'The playlist is full (200 items). Remove an item first.' });
    try { await p; out.err1 = 'resolved'; } catch (err) { out.err1 = err.message; setLocalMessage(err.message, 'error', false); }
    localUpload = null;
    out.pendingAfterError = pendingWait === null;
    out.msg1 = message.text;
    out.kind1 = message.kind;
    // 2. An aborted upload settles an uploadAck wait.
    p = requestWait({ type: 'uploadChunk', uploadId: 'u2', data: 'AA==' }, 'uploadAck', 'u2', 400);
    dispatchPluginPayload({ type: 'uploadDone', uploadId: 'u2', ok: false, message: 'The upload size did not match the file.' });
    try { await p; out.err2 = 'resolved'; } catch (err) { out.err2 = err.message; }
    out.pendingAfterAbort = pendingWait === null;
    // 3. An abort for another upload id does not settle this wait; a matching ack does.
    p = requestWait({ type: 'uploadChunk', uploadId: 'u3', data: 'AA==' }, 'uploadAck', 'u3', 400);
    dispatchPluginPayload({ type: 'uploadDone', uploadId: 'other', ok: false, message: 'Not mine.' });
    out.pendingAfterOther = pendingWait !== null;
    dispatchPluginPayload({ type: 'uploadAck', uploadId: 'u3', received: 1 });
    try { await p; out.ack3 = 'resolved'; } catch (err) { out.ack3 = err.message; }
    out.pendingAfterAck = pendingWait === null;
    // 4. An error reply during uploadEnd settles it at once.
    p = requestWait({ type: 'uploadEnd', uploadId: 'u4' }, 'uploadDone', 'u4', 400);
    dispatchPluginPayload({ type: 'error', message: 'The upload expired. Try again.' });
    try { await p; out.err4 = 'resolved'; } catch (err) { out.err4 = err.message; }
    // 5. A rejected demo switch releases the demo lock and shows the reason.
    demoBusy = true;
    dispatchPluginPayload({ type: 'error', message: 'Wait for the current file to finish first.' });
    out.demoBusy = demoBusy;
    out.demoMsg = message.text;
    // 6. A normal uploadDone resolves and clears the pending wait.
    p = requestWait({ type: 'uploadEnd', uploadId: 'u5' }, 'uploadDone', 'u5', 400);
    dispatchPluginPayload({ type: 'uploadDone', uploadId: 'u5', ok: true });
    try { await p; out.ok5 = 'resolved'; } catch (err) { out.ok5 = err.message; }
    out.pendingAfterDone = pendingWait === null;
    // 7. Auto-start controls and stop hints.
    initElements(); bindControls();
    const oneItem = [{ id: 'a', name: 'One.png', kind: 'image', format: 'png', width: 96, height: 64, frames: 1, durationMs: 0 }];
    const base = {
      phase: 'ready', version: '1.8.0', paused: false, canPause: true, error: '', note: '', uploadBusy: false, backupBusy: false,
      coverage: { cols: 5, rows: 3, total: 15, used: 15, keys: [], missing: [] },
      gif: { name: 'Demo animation', demo: true, kind: 'gif', width: 400, height: 224, frames: 48, durationMs: 3200, bytes: 0 },
      options: { speed: 1, fit: 'fill', gaps: true },
      screensaver: {
        active: false, running: false, items: oneItem, intervalSec: 60, autoStart: true, autoStartBlocked: false,
        idleMinutes: 2, idleArmed: true, idleRemainingMs: 65000, pressCount: 0, maxItems: 200, index: -1, nextChangeMs: 0,
        screenOffMinutes: 15, maxScreenOffMinutes: 1440, displayOff: false, screenOffInMs: 30000,
        fadeMs: 500, wakeFadeMs: 0, fadeChoices: [0, 250, 500, 1000, 2000],
      },
    };
    applyStatus(base);
    out.fadeValue = els.saverFade.value;
    out.fadeDisabled = els.saverFade.disabled;
    window.__sent = [];
    els.saverFade.value = '1000';
    if (els.saverFade._listeners && els.saverFade._listeners.change) els.saverFade._listeners.change();
    out.fadeSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    applyStatus({ ...base, screensaver: { ...base.screensaver, fadeMs: 1234 } });
    out.fadeFallback = els.saverFade.value;
    applyStatus(base);
    out.wakeFadeValue = els.saverWakeFade.value;
    out.wakeFadeDisabled = els.saverWakeFade.disabled;
    window.__sent = [];
    els.saverWakeFade.value = '1000';
    if (els.saverWakeFade._listeners && els.saverWakeFade._listeners.change) els.saverWakeFade._listeners.change();
    out.wakeFadeSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    applyStatus({ ...base, screensaver: { ...base.screensaver, wakeFadeMs: 777 } });
    out.wakeFadeFallback = els.saverWakeFade.value;
    applyStatus({ ...base, screensaver: { ...base.screensaver, screenOffMinutes: 0 } });
    out.wakeFadeDisabledNever = els.saverWakeFade.disabled;
    applyStatus(base);
    out.autoChecked = els.saverAutoStart.checked;
    out.autoDisabled = els.saverAutoStart.disabled;
    out.idleValue = els.saverIdle.value;
    out.idleDisabled = els.saverIdle.disabled;
    out.subIdle = els.saverStatusSub.textContent;
    out.screenOffValue = els.saverScreenOff.value;
    out.screenOffDisabled = els.saverScreenOff.disabled;
    applyStatus({ ...base, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 0, screenOffInMs: 30000 } });
    out.subScreenOff = els.saverStatusSub.textContent;
    window.__sent = [];
    els.saverScreenOff.value = '5';
    if (els.saverScreenOff._listeners && els.saverScreenOff._listeners.change) els.saverScreenOff._listeners.change();
    out.screenOffSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    window.__sent = [];
    els.saverIdle.value = '4';
    if (els.saverIdle._listeners && els.saverIdle._listeners.change) els.saverIdle._listeners.change();
    out.idleSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    els.saverAutoStart.checked = false;
    if (els.saverAutoStart._listeners && els.saverAutoStart._listeners.change) els.saverAutoStart._listeners.change();
    out.autoSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    applyStatus({ ...base, screensaver: { ...base.screensaver, autoStart: false, idleMinutes: 4, idleArmed: false, idleRemainingMs: 0 } });
    out.autoCheckedOff = els.saverAutoStart.checked;
    out.idleDisabledOff = els.saverIdle.disabled;
    out.idleValueOff = els.saverIdle.value;
    out.subOff = els.saverStatusSub.textContent;
    applyStatus({ ...base, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 0 } });
    out.stopHint0 = els.saverStatusSub.textContent;
    applyStatus({ ...base, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 1 } });
    out.stopHint1 = els.saverStatusSub.textContent;
    applyStatus({ ...base, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 0, profileTakeover: 'pending' } });
    out.takePending = els.saverStatusSub.textContent;
    applyStatus({ ...base, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 0, profileTakeover: 'active' } });
    out.takeActive = els.saverStatusSub.textContent;
    applyStatus({ ...base, coverage: { ...base.coverage, used: 1, missing: [4, 4] }, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 0, profileTakeover: 'unavailable' } });
    out.takeUnavailable = els.saverStatusSub.textContent;
    out.takeUnavailableHint = els.coverageHint.innerHTML;
    out.stopHintFallback0 = els.saverStatusSub.textContent;
    applyStatus({ ...base, coverage: { ...base.coverage, used: 1, missing: [4, 4] }, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 1, profileTakeover: 'unavailable' } });
    out.stopHintFallback1 = els.saverStatusSub.textContent;
    applyStatus({ ...base, screensaver: { ...base.screensaver, autoStartBlocked: true } });
    out.subBlocked = els.saverStatusSub.textContent;
    applyStatus({ ...base, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 0, displayOff: true, screenOffInMs: 0 } });
    out.sleepMain = els.saverStatusMain.textContent;
    out.sleepSub = els.saverStatusSub.textContent;
    applyStatus({ ...base, coverage: { ...base.coverage, used: 1, missing: [4, 4] }, screensaver: { ...base.screensaver, active: true, index: 0, nextChangeMs: 12000, pressCount: 0, displayOff: true, screenOffInMs: 0, profileTakeover: 'unavailable' } });
    out.sleepSubFallback = els.saverStatusSub.textContent;

    // 8. Shuffle switch and per-item time/fit controls.
    applyStatus({ ...base, screensaver: { ...base.screensaver, shuffle: false } });
    out.shuffleCheckedOff = els.saverShuffle.checked;
    window.__sent = [];
    els.saverShuffle.checked = true;
    if (els.saverShuffle._listeners && els.saverShuffle._listeners.change) els.saverShuffle._listeners.change();
    out.shuffleSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    const optItem = { id: 'a', name: 'One.png', kind: 'image', format: 'png', width: 96, height: 64, frames: 1, durationMs: 0, intervalSec: 30, fit: 'fit' };
    applyStatus({ ...base, screensaver: { ...base.screensaver, shuffle: true, items: [optItem] } });
    out.shuffleCheckedOn = els.saverShuffle.checked;
    function allNodes(root) {
      const outNodes = [];
      function walk(node) {
        if (!node) return;
        outNodes.push(node);
        const kids = node.children || [];
        for (const kid of kids) walk(kid);
      }
      walk(root);
      return outNodes;
    }
    function findSelect(id) {
      const found = allNodes(els.saverList).filter((n) => n && n.id === id);
      return found.length ? found[found.length - 1] : null;
    }
    const timeSel = findSelect('pl-intervalSec-a');
    const fitSel = findSelect('pl-fit-a');
    out.itemSelectsPresent = !!(timeSel && fitSel);
    out.itemTimeValue = timeSel ? timeSel.value : '';
    out.itemFitValue = fitSel ? fitSel.value : '';
    window.__sent = [];
    if (timeSel) { timeSel.value = '120'; timeSel._listeners.change(); }
    out.itemTimeSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    window.__sent = [];
    if (fitSel) { fitSel.value = ''; fitSel._listeners.change(); }
    out.itemFitSent = window.__sent.length ? window.__sent[window.__sent.length - 1].payload : null;
    out.mediaFileOk = isMediaFile({ name: 'A.GIF', type: '' }) && isMediaFile({ name: 'photo.jpeg', type: '' }) && !isMediaFile({ name: 'notes.txt', type: 'text/plain' });
    out.hiddenDrop = isHiddenDropPath('folder/.DS_Store') && isHiddenDropPath('__MACOSX/a.png') && !isHiddenDropPath('folder/a.png');
    out.backupExtOk = isBackupFile({ name: 'x.GIFDECK-BACKUP' }) && !isBackupFile({ name: 'x.zip' });
    const mkDropFile = (name, bytes, type) => ({ name, size: bytes.length, type: type || '', arrayBuffer: async () => bytes.buffer });
    const leafEntry = (name, bytes, type) => ({ isFile: true, isDirectory: false, name, file: (cb) => cb(mkDropFile(name, bytes, type)) });
    const nestedDir = { isFile: false, isDirectory: true, name: 'Sub', createReader() { let calls = 0; return { readEntries(cb) { calls += 1; if (calls === 1) cb([leafEntry('c.png', new Uint8Array([5]))]); else cb([]); } }; } };
    const rootDir = { isFile: false, isDirectory: true, name: 'Folder', createReader() { let calls = 0; return { readEntries(cb) { calls += 1; if (calls === 1) cb([leafEntry('B.PNG', new Uint8Array([1, 1])), leafEntry('a.jpg', new Uint8Array([2, 2, 2])), leafEntry('notes.txt', new Uint8Array([9, 9]), 'text/plain'), nestedDir]); else cb([]); } }; } };
    const dropped = await collectDroppedFiles({ items: [
      { webkitGetAsEntry: () => leafEntry('Clip.GIF', new Uint8Array([3, 3, 3, 3])) },
      { webkitGetAsEntry: () => rootDir },
    ] });
    out.dropCollected = dropped.map((f) => (f.dropPath || f.name) + ':' + f.size).join('|');
    out.dropFallback = (await collectDroppedFiles({ files: [mkDropFile('plain.png', new Uint8Array([4]))] })).map((f) => f.name).join(',');

    // 9. UI backup export and restore flows (WebSocket replies simulated).
    document.__lastClicked = null;
    document.__lastBlob = null;
    window.__confirmCalled = 0;
    window.confirm = () => { window.__confirmCalled += 1; return true; };
    window.__importFail = false;
    const rawBytes = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const fakeFile = { name: 'Test.gifdeck-backup', size: 6, slice: (a, b) => ({ arrayBuffer: async () => rawBytes.buffer }) };
    window.__sent = [];
    ws = { readyState: 1, closed: false, send: function (text) {
      const m = JSON.parse(text); window.__sent.push(m); const p = m.payload || {};
      if (p.type === 'backupExportStart') setTimeout(() => dispatchPluginPayload({ type: 'backupReady', transferId: p.transferId, name: 'GIF-Deck-Backup-20260101-120000.gifdeck-backup', size: 5, itemCount: 1 }), 0);
      if (p.type === 'backupExportPull') setTimeout(() => dispatchPluginPayload({ type: 'backupChunk', transferId: p.transferId, data: btoa('hello'), sent: 5, size: 5, done: true }), 0);
      if (p.type === 'backupImportStart') setTimeout(() => dispatchPluginPayload({ type: 'backupImportReady', transferId: p.transferId, name: p.name, size: p.size }), 0);
      if (p.type === 'backupImportChunk') { window.__importChunk = p; setTimeout(() => dispatchPluginPayload({ type: 'backupImportAck', transferId: p.transferId, received: p.size || 0 }), 0); }
      if (p.type === 'backupImportEnd') setTimeout(() => dispatchPluginPayload(window.__importFail ? { type: 'backupImportDone', transferId: p.transferId, ok: false, message: 'Backup is damaged.' } : { type: 'backupImportDone', transferId: p.transferId, ok: true, itemCount: 2 }), 0);
    } };
    applyStatus({ ...base, screensaver: { ...base.screensaver, items: [oneItem] } });
    await startBackupExport();
    out.exportMsg = message.text;
    out.exportKind = message.kind;
    out.exportTypes = window.__sent.map((m) => m.payload && m.payload.type);
    out.exportDownload = document.__lastClicked && document.__lastClicked.download;
    out.exportBlobSize = document.__lastBlob && document.__lastBlob.parts
      ? document.__lastBlob.parts.reduce((n, part) => n + part.length, 0) : -1;
    out.exportBlobType = document.__lastBlob && document.__lastBlob.type;
    out.localBackupAfterExport = localBackup;
    window.__sent = [];
    window.__importFail = false;
    await restoreBackupFile(fakeFile);
    out.importConfirm = window.__confirmCalled;
    out.importTypes = window.__sent.map((m) => m.payload && m.payload.type);
    out.importMsg = message.text;
    out.importKind = message.kind;
    out.importChunk = window.__importChunk && window.__importChunk.data;
    out.localBackupAfterImport = localBackup;
    window.__sent = [];
    window.__importFail = true;
    await restoreBackupFile(fakeFile, true);
    out.failMsg = message.text;
    out.failKind = message.kind;
    out.failCancel = window.__sent.some((m) => m.payload && m.payload.type === 'backupCancel');
    out.localBackupAfterFail = localBackup;
    return out;
  })()`, context);
  eq(result.err1, 'The playlist is full (200 items). Remove an item first.', 'PI shows the uploadStart error');
  eq(result.pendingAfterError, true, 'PI clears the pending uploadStart wait');
  eq(result.msg1, 'The playlist is full (200 items). Remove an item first.', 'PI shows the real uploadStart error text');
  eq(result.kind1, 'error', 'PI shows the uploadStart error as an error');
  eq(result.err2, 'The upload size did not match the file.', 'PI settles an aborted chunk upload');
  eq(result.pendingAfterAbort, true, 'PI clears the pending chunk wait');
  eq(result.pendingAfterOther, true, 'PI ignores an abort for another upload id');
  eq(result.ack3, 'resolved', 'PI resolves a matching uploadAck');
  eq(result.pendingAfterAck, true, 'PI clears the pending wait after an ack');
  eq(result.err4, 'The upload expired. Try again.', 'PI settles uploadEnd on an error');
  eq(result.demoBusy, false, 'PI releases the demo lock on an error');
  eq(result.demoMsg, 'Wait for the current file to finish first.', 'PI shows the demo error');
  eq(result.ok5, 'resolved', 'PI resolves a successful uploadDone');
  eq(result.pendingAfterDone, true, 'PI clears the pending wait after uploadDone');
  eq(result.autoChecked, true, 'PI shows auto-start on by default');
  eq(result.autoDisabled, false, 'PI enables the auto-start switch when ready');
  eq(result.idleValue, '2', 'PI shows the saved idle time');
  eq(result.idleDisabled, false, 'PI enables the idle time when auto-start is on');
  check(/auto-starts in 1:05/.test(result.subIdle), 'PI shows the idle countdown');
  eq(result.idleSent && result.idleSent.type, 'setSaverOptions', 'changing idle time sends setSaverOptions');
  eq(result.idleSent && result.idleSent.idleMinutes, 4, 'PI sends the chosen idle minutes');
  eq(result.autoSent && result.autoSent.type, 'setSaverOptions', 'toggling auto-start sends setSaverOptions');
  eq(result.autoSent && result.autoSent.autoStart, false, 'PI sends autoStart false when switched off');
  eq(result.autoCheckedOff, false, 'PI reflects auto-start off from status');
  eq(result.idleDisabledOff, true, 'PI disables idle time when auto-start is off');
  eq(result.idleValueOff, '4', 'PI keeps the saved idle time while auto-start is off');
  check(/Ready to loop 1 item/.test(result.subOff) && !/auto-starts/.test(result.subOff), 'PI hides the idle countdown when auto-start is off');
  check(/Double-click any deck key to stop/.test(result.stopHint0), 'PI tells the user to double-click before any click');
  check(/again to stop/.test(result.stopHint1), 'PI tells the user one more click stops after the first click');
  check(/filling all 15 keys/.test(result.takePending), 'PI shows that the full-deck profile is being applied');
  check(/all 15 keys covered/.test(result.takeActive), 'PI shows that the full-deck profile covers all keys');
  check(/not installed/.test(result.takeUnavailable), 'PI explains when the bundled profile is not installed');
  check(/Double-click the GIF Deck key to stop/.test(result.stopHintFallback0), 'fallback hint asks for a GIF Deck key');
  check(/Click the GIF Deck key again to stop/.test(result.stopHintFallback1), 'fallback second-click hint asks for the GIF Deck key');
  check(/reinstall or update the plugin/i.test(result.takeUnavailableHint), 'PI explains how to install the missing full-deck profile');
  check(/auto-start is off until restart/.test(result.subBlocked) && !/auto-starts after/.test(result.subBlocked), 'PI explains that auto-start is blocked after unregistration');
  eq(result.screenOffValue, '15', 'PI shows the default screen-off time');
  eq(result.screenOffDisabled, false, 'PI enables the screen-off time when ready');
  check(/screen off in 0:30/.test(result.subScreenOff), 'PI shows the screen-off countdown');
  eq(result.screenOffSent && result.screenOffSent.type, 'setSaverOptions', 'changing screen-off time sends setSaverOptions');
  eq(result.screenOffSent && result.screenOffSent.screenOffMinutes, 5, 'PI sends the chosen screen-off minutes');
  eq(result.fadeValue, '500', 'PI shows the default fade time');
  eq(result.fadeDisabled, false, 'PI enables the fade time when ready');
  eq(result.fadeSent && result.fadeSent.type, 'setSaverOptions', 'changing fade time sends setSaverOptions');
  eq(result.fadeSent && result.fadeSent.fadeMs, 1000, 'PI sends the chosen fade time');
  eq(result.fadeFallback, '500', 'PI falls back to 0.5 seconds for an invalid fade value');
  eq(result.wakeFadeValue, '0', 'PI shows wake fade off by default');
  eq(result.wakeFadeDisabled, false, 'PI enables wake fade when ready');
  eq(result.wakeFadeSent && result.wakeFadeSent.type, 'setSaverOptions', 'changing wake fade sends setSaverOptions');
  eq(result.wakeFadeSent && result.wakeFadeSent.wakeFadeMs, 1000, 'PI sends the chosen wake fade time');
  eq(result.wakeFadeFallback, '0', 'PI falls back to Off for an invalid wake fade value');
  eq(result.wakeFadeDisabledNever, true, 'PI disables wake fade when screen off is Never');
  check(/Screen is off/.test(result.sleepMain) && /Tap any deck key/.test(result.sleepSub), 'PI explains that the screen is off and how to wake it');
  check(/Tap the GIF Deck key/.test(result.sleepSubFallback), 'PI asks for a GIF Deck key when only that key is covered');
  eq(result.shuffleCheckedOff, false, 'PI shows shuffle off by default');
  eq(result.shuffleSent && result.shuffleSent.type, 'setSaverOptions', 'toggling shuffle sends setSaverOptions');
  eq(result.shuffleSent && result.shuffleSent.shuffle, true, 'toggling shuffle sends shuffle true');
  eq(result.shuffleCheckedOn, true, 'PI reflects shuffle on from status');
  eq(result.itemSelectsPresent, true, 'PI renders per-item time and fit selects');
  eq(result.itemTimeValue, '30', 'per-item time select shows the saved override');
  eq(result.itemFitValue, 'fit', 'per-item fit select shows the saved override');
  eq(result.itemTimeSent && result.itemTimeSent.type, 'setSaverItemOptions', 'changing item time sends setSaverItemOptions');
  eq(result.itemTimeSent && result.itemTimeSent.id, 'a', 'item time change targets the item');
  eq(result.itemTimeSent && result.itemTimeSent.intervalSec, 120, 'item time change sends the chosen time');
  eq(result.itemFitSent && result.itemFitSent.type, 'setSaverItemOptions', 'changing item fit sends setSaverItemOptions');
  eq(result.itemFitSent && result.itemFitSent.fit, null, 'choosing Default clears the per-item fit override');
  eq(result.mediaFileOk, true, 'folder and drop media filtering accepts GIF/PNG/JPG');
  eq(result.hiddenDrop, true, 'folder and drop filtering skips hidden and macOS resource files');
  eq(result.backupExtOk, true, 'backup file detection uses the .gifdeck-backup extension');
  eq(result.dropCollected, 'Clip.GIF:4|Folder/B.PNG:2|Folder/a.jpg:3|Folder/notes.txt:2|Folder/Sub/c.png:1', 'drag-and-drop walks nested folders and keeps relative paths');
  eq(result.dropFallback, 'plain.png', 'drag-and-drop falls back to dataTransfer.files');
  eq(result.exportMsg, 'Backup saved: GIF-Deck-Backup-20260101-120000.gifdeck-backup (5 B).', 'PI shows the backup saved message');
  eq(result.exportKind, 'ok', 'backup saved message is a success');
  eq(result.exportTypes.filter((t) => t !== 'getStatus').join(','), 'backupExportStart,backupExportPull', 'PI requests the backup and pulls its chunks');
  eq(result.exportDownload, 'GIF-Deck-Backup-20260101-120000.gifdeck-backup', 'PI downloads the backup with its suggested name');
  eq(result.exportBlobSize, 5, 'PI assembles the downloaded backup bytes');
  eq(result.exportBlobType, 'application/octet-stream', 'PI downloads the backup as binary data');
  eq(result.localBackupAfterExport, null, 'PI clears the backup lock after export');
  eq(result.importConfirm, 1, 'restoring a backup asks for confirmation');
  eq(result.importTypes.filter((t) => t !== 'getStatus').join(','), 'backupImportStart,backupImportChunk,backupImportEnd', 'PI uploads the backup and ends the restore');
  eq(result.importChunk, 'AQIDBAUG', 'PI sends backup bytes as base64 chunks');
  eq(result.importMsg, 'Backup restored: 2 playlist items and screensaver settings.', 'PI shows the restored message');
  eq(result.importKind, 'ok', 'restored message is a success');
  eq(result.localBackupAfterImport, null, 'PI clears the backup lock after import');
  eq(result.failMsg, 'Backup is damaged.', 'PI shows the backend restore error');
  eq(result.failKind, 'error', 'restore failure is shown as an error');
  eq(result.failCancel, true, 'PI cancels the transfer after a restore error');
  eq(result.localBackupAfterFail, null, 'PI clears the backup lock after a failed restore');
  const piHtml = fs.readFileSync(path.join(BUILT_PLUGIN, 'propertyInspector', 'index.html'), 'utf8');
  check(/backlight stays on/.test(piHtml), 'PI says the CN001 backlight stays on');
  check(/Automatic screen off for the CN001/.test(piHtml), 'PI points to Stream Controller Automatic screen off for the backlight');
  const builtManifest = JSON.parse(fs.readFileSync(path.join(BUILT_PLUGIN, 'manifest.json'), 'utf8'));
  eq(builtManifest.Actions[0].States[0].Image, 'static/key-icon.png', 'action default image is the 144px key icon');
}

// ---------------------------------------------------------------------------
// Mock host helpers for integration tests
// ---------------------------------------------------------------------------
function makeUploadGif() {
  // 200 x 112, 12 frames of noisy color. Compresses to > 48 KB so the upload
  // uses several chunks. Each frame differs, so tile animations are distinct.
  const { GifWriter } = require('omggif');
  const w = 200;
  const h = 112;
  const frames = 12;
  const palette = [0x080c18, 0xe8455a, 0x38bdf8, 0x60d394, 0xf7c948, 0xa78bfa, 0xf472b6, 0x4f7cff];
  const buf = Buffer.alloc(4 * 1024 * 1024);
  const gw = new GifWriter(buf, w, h, { palette, loop: 0 });
  let seed = 0x1234567;
  const rnd = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let f = 0; f < frames; f++) {
    const pixels = Buffer.alloc(w * h);
    for (let i = 0; i < pixels.length; i++) pixels[i] = Math.floor(rnd() * palette.length);
    gw.addFrame(0, 0, w, h, pixels, { delay: 10, disposal: 1 });
  }
  return Buffer.from(buf.subarray(0, gw.end()));
}

function makeStillPng() {
  const { PNG } = require('pngjs');
  const w = 96, h = 64;
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      png.data[o] = (x * 2) & 255;
      png.data[o + 1] = 40 + ((y * 2) & 127);
      png.data[o + 2] = 220;
      png.data[o + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeStillPngVariant() {
  const { PNG } = require('pngjs');
  const w = 96, h = 64;
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      png.data[o] = 230 - ((x * 2) & 31);
      png.data[o + 1] = 190 - ((y * 2) & 63);
      png.data[o + 2] = 40 + ((x + y) & 31);
      png.data[o + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

function makeStillJpeg() {
  const jpeg = require('jpeg-js');
  const w = 80, h = 60;
  const data = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      data[o] = 240 - ((x * 2) & 63);
      data[o + 1] = 90 + ((y * 2) & 63);
      data[o + 2] = 30;
      data[o + 3] = 255;
    }
  }
  return jpeg.encode({ data, width: w, height: h }, 88).data;
}

function debugSummary(host, child) {
  const lines = [];
  const recent = host.log.slice(-25).map((m) => {
    if (m.event === 'setImage') return `setImage context=${m.context} imageLength=${m.payload && m.payload.image ? m.payload.image.length : 0}`;
    if (m.event === 'setBackground') return `setBackground device=${m.device} imageLength=${m.payload && m.payload.image ? m.payload.image.length : 0} clearIcon=${m.payload && m.payload.clearIcon}`;
    if (m.event === 'stopBackground' || m.event === 'registrationScreenSaverEvent') return `${m.event} device=${m.device} context=${m.context || ''}`;
    if (m.event === 'switchToProfile') return `switchToProfile device=${m.device} profile=${JSON.stringify(m.payload && m.payload.profile)} context=${m.context}`;
    if (m.event === 'sendToPropertyInspector') {
      const p = m.payload || {};
      return `sendToPI ctx=${m.context} type=${p.type} phase=${p.phase || ''} used=${p.coverage ? p.coverage.used : ''} demo=${p.gif ? p.gif.demo : ''} name=${p.gif ? p.gif.name : ''} err=${p.error || p.message || ''}`;
    }
    return `${m.event} ${m.event === 'registerPlugin' ? m.uuid : ''}`;
  });
  lines.push('Recent plugin messages:');
  for (const line of recent) lines.push('  ' + line);
  lines.push(`Connections: ${host.connections}`);
  if (host.protocolError) lines.push('Mock host protocol error: ' + host.protocolError);
  if (host.piRoutingErrors.length) {
    lines.push('Dropped PI messages (bad context):');
    for (const err of host.piRoutingErrors.slice(-10)) lines.push('  ' + err);
  }
  if (child && child._stderr && child._stderr.trim()) {
    const tail = child._stderr.trim().split(/\r?\n/).slice(-20);
    lines.push('Plugin stderr tail:');
    for (const line of tail) lines.push('  ' + line);
  }
  return lines.join('\n');
}

function spawnPlugin({ pluginDir, dataDir, tmpRoot, host, saverMs, idleMs, takeoverMs, screenOffMs, itemMs, recoveryMs, backupChunk }) {
  const args = [
    path.join(pluginDir, 'plugin', 'index.js'),
    '-port', String(host.port),
    '-pluginUUID', PLUGIN_UUID,
    '-registerEvent', 'registerPlugin',
    '-info', JSON.stringify({
      application: { platform: 'windows', version: '3.10.206.1103', language: 'en' },
      plugin: { uuid: PLUGIN_UUID, version: '1.8.0' },
      devices: [
        { id: 'CN001V3Device', name: 'CN001V3Device', size: { columns: 5, rows: 3 }, type: 2 },
      ],
    }),
  ];
  const child = spawn(process.execPath, args, {
    cwd: tmpRoot,
    env: {
      ...process.env,
      GIFDECK_DATA_DIR: dataDir,
      APPDATA: path.join(tmpRoot, 'appdata-unused'),
      ...(saverMs ? { GIFDECK_TEST_SAVER_MS: String(saverMs) } : {}),
      ...(idleMs ? { GIFDECK_TEST_IDLE_MS: String(idleMs) } : {}),
      ...(takeoverMs ? { GIFDECK_TEST_TAKEOVER_MS: String(takeoverMs) } : {}),
      ...(screenOffMs ? { GIFDECK_TEST_SCREEN_OFF_MS: String(screenOffMs) } : {}),
      ...(itemMs ? { GIFDECK_TEST_SAVER_ITEM_MS: String(itemMs) } : {}),
      ...(recoveryMs ? { GIFDECK_TEST_RECOVERY_MS: String(recoveryMs) } : {}),
      ...(backupChunk ? { GIFDECK_TEST_BACKUP_CHUNK: String(backupChunk) } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child._stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk) => {
    child._stderr += chunk.toString();
    if (child._stderr.length > 20000) child._stderr = child._stderr.slice(-12000);
  });
  child.on('error', (err) => { child._stderr += '\nspawn error: ' + err.message; });
  return child;
}

function waitExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (child.exitCode !== null) {
      resolve({ code: child.exitCode, signal: child.signalCode });
      return;
    }
    const timer = setTimeout(() => reject(new Error('Plugin did not exit in time')), timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill(); } catch (_) { /* ignore */ }
  try {
    await waitExit(child, 3000);
  } catch (_) {
    try { child.kill('SIGKILL'); } catch (__) { /* ignore */ }
  }
}

async function killChildHard(child) {
  if (!child || child.exitCode !== null) return;
  try { child.kill('SIGKILL'); } catch (_) { try { child.kill(); } catch (__) { /* ignore */ } }
  try { await waitExit(child, 3000); } catch (_) { try { child.kill(); } catch (__) { /* ignore */ } }
}

function isKeyContext(ctx) {
  return typeof ctx === 'string' && /-key-\d-\d$/.test(ctx);
}

const KEY_ORDER = [];
for (let row = 0; row < 3; row++) {
  for (let col = 0; col < 5; col++) KEY_ORDER.push([col, row]);
}

function sendUserKeyAppear(host, context, col, row) {
  const msg = {
    event: 'willAppear', action: TILE_UUID, context, device: 'CN001V3Device',
    payload: { controller: 'Keypad', coordinates: { column: col, row }, settings: {}, isInMultiAction: false },
  };
  host.userAppearances.set(context, msg);
  host.send(msg);
}

function appearRun(host, tag, infoContexts) {
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 5; col++) {
      host.send({
        event: 'willAppear',
        action: TILE_UUID,
        context: `${tag}-key-${col}-${row}`,
        device: 'CN001V3Device',
        payload: {
          controller: 'Keypad',
          coordinates: { column: col, row },
          settings: {},
          isInMultiAction: false,
        },
      });
    }
  }
  const info = [
    { context: `${tag}-info-empty-col5`, action: TILE_UUID, controller: '', col: 5, row: 0 },
    { context: `${tag}-info-action-col5`, action: 'com.mirabox.streamdock.time.action1', controller: 'Information', col: 5, row: 1 },
    { context: `${tag}-info-tile-col5`, action: TILE_UUID, controller: 'Information', col: 5, row: 2 },
    { context: `${tag}-info-empty-mid`, action: TILE_UUID, controller: '', col: 2, row: 0 },
  ];
  for (const entry of info) {
    infoContexts.add(entry.context);
    host.send({
      event: 'willAppear',
      action: entry.action,
      context: entry.context,
      device: 'CN001V3Device',
      payload: { controller: entry.controller, coordinates: { column: entry.col, row: entry.row }, settings: {} },
    });
  }
}

function sendSaverSceneKeys(host, tag) {
  const prefix = tag || 'saverdeck';
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 5; col++) {
      host.send({
        event: 'willAppear',
        action: TILE_UUID,
        context: `${prefix}-key-${col}-${row}`,
        device: 'CN001V3Device',
        payload: { controller: 'Keypad', coordinates: { column: col, row }, settings: {}, isInMultiAction: false },
      });
    }
  }
}

function saverSceneContexts(tag) {
  const prefix = tag || 'saverdeck';
  const out = [];
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 5; col++) out.push(`${prefix}-key-${col}-${row}`);
  }
  return out;
}

function primeSaverScene(host) {
  host.savedState = { profile: host.userProfileTag, page: host.userPage };
  host.activeProfileTag = 'saverdeck';
  host.restoredState = null;
  sendSaverSceneKeys(host, 'saverdeck');
}

function findFullFrameBatch(host, from, tag) {
  const seq = KEY_ORDER.map(([col, row]) => `${tag}-key-${col}-${row}`);
  const keyImages = host.log.slice(from).filter((m) => m.event === 'setImage' && isKeyContext(m.context) && m.payload.image !== PLUGIN_ICON_URL);
  for (let i = 0; i + 15 <= keyImages.length; i++) {
    let ok = true;
    for (let j = 0; j < 15; j++) {
      if (keyImages[i + j].context !== seq[j]) { ok = false; break; }
    }
    if (ok) return keyImages.slice(i, i + 15);
  }
  return null;
}

function piMessages(host, from = 0) {
  return host.log.slice(from).filter((m) => m.event === 'sendToPropertyInspector');
}

function checkPiRouting(host, expectedContext, from, label) {
  const msgs = piMessages(host, from);
  check(msgs.length > 0, `${label}: PI messages were sent`);
  eq(msgs.filter((m) => m.context !== expectedContext).length, 0, `${label}: PI replies use the panel action context`);
  eq(msgs.filter((m) => m.context === PI_UUID_CONTEXT).length, 0, `${label}: PI UUID is never used as the reply context`);
  eq(host.piRoutingErrors.length, 0, `${label}: no PI message was dropped for a wrong context`);
}

async function main() {
  if (!fs.existsSync(path.join(BUILT_PLUGIN, 'plugin', 'index.js'))) {
    throw new Error('Built plugin not found. Run "python tools/build.py" first.');
  }

  console.log('GIF Deck self-test\n');

  await step('PNG writer round-trip', async () => { testPngEncoder(); });
  await step('GIF engine: delays, disposal, errors, 5x3 tiling, cancel', async () => { testGifEngine(); });
  await step('Image engine: PNG/JPEG decode, limits, still-frame tiling', async () => { await testImageEngine(); });
  await step('Property Inspector client: errors and aborted uploads settle waits', async () => { await testPiClientErrors(); });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gifdeck-selftest-'));
  const pluginDir = path.join(tmpRoot, 'com.freebuff.streamdock.gifdeck.sdPlugin');
  fs.cpSync(BUILT_PLUGIN, pluginDir, {
    recursive: true,
    filter: (src) => !src.split(path.sep).includes('log'),
  });
  const dataDir = path.join(tmpRoot, 'pluginData');
  const host = new MockHost();
  let child = null;
  const infoContexts = new Set();
  const overallTimer = setTimeout(() => {
    console.error('\nSelf-test hard timeout. Aborting.');
    try { if (child) child.kill(); } catch (_) { /* ignore */ }
    process.exit(1);
  }, 420000);

  try {
    await host.start();

    await step('Plugin registers, loads defaults, and prepares the bundled demo', async () => {
      child = spawnPlugin({ pluginDir, dataDir, tmpRoot, host, saverMs: SAVER_TEST_MS, idleMs: 3600000 });
      await host.waitFor(
        (m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID,
        'registerPlugin', 0, 8000
      );
      await host.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings', 0, 3000);
      host.sendGlobalSettings({});
      const appearFrom = host.log.length;
      host.openPi(PI_ACTION_RUN1);
      const pushed = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.context === PI_ACTION_RUN1 &&
          m.payload && m.payload.type === 'status',
        'status pushed on propertyInspectorDidAppear', appearFrom, 5000
      );
      eq(pushed.context, PI_ACTION_RUN1, 'appear push uses the action-instance context');
      host.sendToPlugin({ type: 'getStatus' });
      const status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.demo === true,
        'ready demo status', 0, 30000
      );
      checkPiRouting(host, PI_ACTION_RUN1, appearFrom, 'initial panel');
      eq(status.version, '1.8.0', 'status version');
      eq(status.gif.kind, 'gif', 'demo status kind');
      eq(status.gif.format, 'gif', 'demo status format');
      eq(status.main.name, 'Demo animation', 'main name');
      eq(status.main.demo, true, 'main is demo');
      eq(status.screensaver.active, false, 'screensaver off at start');
      eq(status.screensaver.running, false, 'screensaver not running at start');
      eq(status.screensaver.intervalSec, 60, 'default screensaver interval');
      eq(status.screensaver.items.length, 0, 'empty playlist at start');
      eq(status.screensaver.maxItems, 200, 'playlist cap');
      eq(status.screensaver.intervals.join(','), '30,60,120,300', 'screensaver interval choices');
      eq(status.screensaver.autoStart, true, 'auto-start is on by default');
      eq(status.screensaver.autoStartBlocked, false, 'auto-start is not blocked by default');
      eq(status.screensaver.idleMinutes, 2, 'default idle time is 2 minutes');
      eq(status.screensaver.idleMinutesChoices.join(','), '1,2,3,4,5', 'idle minute choices');
      eq(status.screensaver.fadeMs, 500, 'default fade time is 0.5 seconds');
      eq(status.screensaver.wakeFadeMs, 0, 'default wake fade is off');
      eq(status.screensaver.idleArmed, false, 'no idle timer before GIF keys appear');
      eq(status.screensaver.pressCount, 0, 'no stop presses at start');
      eq(status.screensaver.pressesToStop, 2, 'two presses stop the screensaver');
      eq(status.screensaver.profileTakeover, 'off', 'no profile takeover while the screensaver is off');
      eq(status.screensaver.fullDeckProfile, false, 'no full-deck profile while the screensaver is off');
      eq(status.screensaver.index, -1, 'no playlist index at start');
      eq(status.screensaver.nextChangeMs, 0, 'no countdown at start');
      eq(status.gif.name, 'Demo animation', 'demo GIF name');
      eq(status.gif.width, 620, 'demo width');
      eq(status.gif.height, 357, 'demo height');
      eq(status.gif.frames, 48, 'demo frame count');
      eq(status.gif.durationMs, 2880, 'demo loop duration');
      eq(status.gif.tileSize, 144, 'tile size');
      eq(status.gif.fit, 'fill', 'default fit');
      eq(status.gif.gaps, true, 'default gaps');
      eq(status.gif.speed, 1, 'default speed');
      eq(status.paused, false, 'not paused');
      eq(status.canPause, true, 'can pause');
      eq(status.uploadBusy, false, 'not uploading');
      eq(status.options.fit, 'fill', 'options fit');
      eq(status.options.gaps, true, 'options gaps');
      eq(status.options.speed, 1, 'options speed');
      eq(status.coverage.used, 0, 'no keys yet');
      eq(status.coverage.total, 15, 'total keys 15');
      eq(status.coverage.cols, 5, 'coverage cols');
      eq(status.coverage.rows, 3, 'coverage rows');
      eq(status.coverage.keys.length, 15, 'coverage key grid');
    });

    await step('15 keypad keys show unique 144x144 PNG tiles; info slots get nothing', async () => {
      const from = host.log.length;
      appearRun(host, 'run1', infoContexts);
      const full = await host.waitForStatus((s) => s.coverage.used === 15, 'coverage 15', from, 8000);
      eq(full.coverage.total, 15, 'coverage total');
      eq(full.screensaver.idleArmed, false, 'idle timer waits for a playlist before arming');
      eq(full.coverage.missing.length, 0, 'no missing keys');
      eq(full.coverage.keys.filter((k) => k.present).length, 15, 'all 15 present');
      check(full.coverage.keys.every((k) => k.col < 5 && k.row < 3), 'coverage only covers 5x3 keys');

      const batch = await waitUntil(() => findFullFrameBatch(host, from, 'run1'), 6000, 'full 15-key paint batch');
      const images = batch.map((m) => m.payload.image);
      for (const url of images) {
        const png = decodeDataUrlPng(url);
        check(png.width === 144 && png.height === 144, 'each key tile is 144x144');
      }
      eq(new Set(images).size, 15, '15 distinct tiles in one frame');

      for (const ctx of infoContexts) {
        const sent = host.log.slice(from).filter((m) => m.event === 'setImage' && m.context === ctx);
        eq(sent.length, 0, `info context must not get images (${ctx})`);
      }
      for (let row = 0; row < 3; row++) {
        for (let col = 0; col < 5; col++) {
          const ctx = `run1-key-${col}-${row}`;
          const got = host.log.slice(from).filter((m) => m.event === 'setImage' && m.context === ctx);
          check(got.length >= 1, `key ${col},${row} received an image`);
        }
      }
      eq(host.protocolError, null, 'no WebSocket protocol errors');
      checkPiRouting(host, PI_ACTION_RUN1, from, '15-key run');
    });

    await step('Keys animate in sync', async () => {
      const fromKey = 'run1-key-2-1';
      const countFor = (ctx) => new Set(
        host.log.filter((m) => m.event === 'setImage' && m.context === ctx && m.payload.image).map((m) => m.payload.image)
      ).size;
      const before = countFor(fromKey);
      await waitUntil(() => countFor(fromKey) >= before + 3, 2000, 'three more demo frames');
      const after = countFor(fromKey);
      check(after >= before + 3, 'center key advanced through demo frames');
      check(countFor('run1-key-0-0') >= 3, 'corner key animated too');
      // Every key should have the same number of distinct images (same frames sent together).
      const counts = KEY_ORDER.map(([col, row]) => countFor(`run1-key-${col}-${row}`));
      check(Math.max(...counts) - Math.min(...counts) <= 1, 'all keys stay in sync');
    });

    await step('Press a key to pause, press again to resume', async () => {
      let from = host.log.length;
      host.send({
        event: 'keyUp', action: TILE_UUID, context: 'run1-key-2-1',
        payload: { settings: {}, coordinates: { column: 2, row: 1 } },
      });
      const paused = await host.waitForStatus((s) => s.paused === true, 'paused status', from, 3000);
      eq(paused.canPause, true, 'still can pause');
      await sleep(120);
      const quietFrom = host.log.length;
      await sleep(280);
      eq(host.log.slice(quietFrom).filter((m) => m.event === 'setImage' && isKeyContext(m.context)).length, 0, 'no updates while paused');

      from = host.log.length;
      host.send({
        event: 'keyUp', action: TILE_UUID, context: 'run1-key-2-1',
        payload: { settings: {}, coordinates: { column: 2, row: 1 } },
      });
      await host.waitForStatus((s) => s.paused === false, 'resumed status', from, 3000);
      await waitUntil(
        () => host.log.slice(from).filter((m) => m.event === 'setImage' && isKeyContext(m.context)).length >= 15,
        1500, 'repaint after resume'
      );
    });

    await step('Property Inspector change: speed', async () => {
      let from = host.log.length;
      host.sendToPlugin({ type: 'setOptions', options: { speed: 2 } });
      let status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.speed === 2 && s.options.speed === 2,
        'speed 2 status', from, 5000
      );
      eq(status.gif.durationMs, 48 * Math.max(33, Math.round(60 / 2)), 'duration at 2x');
      eq(status.options.fit, 'fill', 'fit unchanged');
      eq(status.options.gaps, true, 'gaps unchanged');

      from = host.log.length;
      host.sendToPlugin({ type: 'setOptions', options: { speed: 1 } });
      status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.speed === 1 && s.options.speed === 1,
        'speed 1 status', from, 5000
      );
      eq(status.gif.durationMs, 2880, 'duration back at 1x');

      const settingsMsgs = host.log.filter((m) => m.event === 'setGlobalSettings');
      const last = settingsMsgs[settingsMsgs.length - 1];
      check(!!last && last.payload.options.speed === 1, 'speed persisted via setGlobalSettings');
    });

    await step('Property Inspector change: fit and gaps rebuild all 15 tiles', async () => {
      const from = host.log.length;
      host.sendToPlugin({ type: 'setOptions', options: { fit: 'fit', gaps: false } });
      const status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.fit === 'fit' && s.gif.gaps === false &&
          s.options.fit === 'fit' && s.options.gaps === false,
        'fit/gaps rebuild status', from, 40000
      );
      eq(status.gif.frames, 48, 'frame count after rebuild');
      eq(status.gif.tileSize, 144, 'tile size after rebuild');
      eq(status.coverage.used, 15, 'coverage kept after rebuild');
      check(
        host.log.slice(from).some((m) => m.event === 'sendToPropertyInspector' && m.payload &&
          m.payload.type === 'status' && m.payload.phase === 'loading'),
        'loading status seen during rebuild'
      );
      const batch = findFullFrameBatch(host, from, 'run1');
      check(!!batch, '15-key paint batch after rebuild');
      eq(new Set(batch.map((m) => m.payload.image)).size, 15, '15 distinct tiles after fit rebuild');

      const restoreFrom = host.log.length;
      host.sendToPlugin({ type: 'setOptions', options: { fit: 'fill', gaps: true } });
      await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.fit === 'fill' && s.gif.gaps === true,
        'restored layout status', restoreFrom, 40000
      );
    });

    const uploadGif = makeUploadGif();
    check(uploadGif.length > CHUNK_SIZE, 'upload fixture is larger than one chunk');
    const pngFixture = makeStillPng();
    const jpgFixture = makeStillJpeg();
    const shaId = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24);
    const gifItemId = shaId(uploadGif);
    const pngItemId = shaId(pngFixture);
    const jpgItemId = shaId(jpgFixture);
    check(pngFixture.length < CHUNK_SIZE && jpgFixture.length < CHUNK_SIZE, 'image fixtures fit one chunk');

    async function currentStatus() {
      const from = host.log.length;
      host.sendToPlugin({ type: 'getStatus' });
      const msg = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'status',
        'status reply', from, 3000
      );
      return msg.payload;
    }

    async function uploadViaPI(data, name, target, targetHost) {
      const h = targetHost || host;
      const uploadId = 'u' + Math.random().toString(36).slice(2, 10);
      const wantTarget = target || 'main';
      let from = h.log.length;
      const startPayload = { type: 'uploadStart', uploadId, name, size: data.length };
      if (target) startPayload.target = target;
      h.sendToPlugin(startPayload);
      await h.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'uploadReady' &&
          m.payload.uploadId === uploadId && m.payload.size === data.length && m.payload.target === wantTarget,
        'uploadReady', from, 5000
      );
      let offset = 0;
      while (offset < data.length) {
        const end = Math.min(offset + CHUNK_SIZE, data.length);
        from = h.log.length;
        h.sendToPlugin({ type: 'uploadChunk', uploadId, data: data.subarray(offset, end).toString('base64') });
        await h.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'uploadAck' &&
            m.payload.uploadId === uploadId && m.payload.received === end,
          'uploadAck', from, 5000
        );
        offset = end;
      }
      from = h.log.length;
      h.sendToPlugin({ type: 'uploadEnd', uploadId });
      const done = await h.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'uploadDone' &&
          m.payload.uploadId === uploadId,
        'uploadDone', from, 40000
      );
      return done;
    }

    await step('Upload rejects oversized files', async () => {
      const from = host.log.length;
      host.sendToPlugin({ type: 'uploadStart', uploadId: 'too-big', name: 'Huge.gif', size: 40 * 1024 * 1024 });
      const err = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'oversize error', from, 3000
      );
      check(/32 MB/.test(err.payload.message), 'oversize error mentions 32 MB');
      await sleep(80);
      const status = await host.waitForStatus(() => true, 'status after reject', 0, 3000);
      eq(status.uploadBusy, false, 'oversize rejection leaves upload idle');
    });

    let savedId = '';
    await step('Chunked GIF upload saves the file, persists state, and plays on 15 keys', async () => {
      const from = host.log.length;
      const doneMsg = await uploadViaPI(uploadGif, 'Test Clip.gif');
      const done = doneMsg.payload;
      eq(done.ok, true, 'uploadDone ok');
      eq(doneMsg.context, PI_ACTION_RUN1, 'uploadDone uses the panel action context');
      // The terminal uploadDone must arrive while uploadBusy is already false.
      const afterDone = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.demo === false && s.gif.name === 'Test Clip.gif',
        'clean status after uploadDone', doneMsg._index, 40000
      );
      eq(afterDone.uploadBusy, false, 'first status after uploadDone is already unlocked');
      eq(afterDone.upload, null, 'first status after uploadDone has no active upload');
      checkPiRouting(host, PI_ACTION_RUN1, from, 'chunked upload');
      const status = afterDone;
      eq(status.gif.frames, 12, 'uploaded frame count');
      eq(status.gif.width, 200, 'uploaded width');
      eq(status.gif.height, 112, 'uploaded height');
      eq(status.gif.tileSize, 144, 'uploaded tile size');
      eq(status.gif.durationMs, 1200, 'uploaded loop duration');
      eq(status.gif.fit, 'fill', 'uploaded fit');
      eq(status.gif.gaps, true, 'uploaded gaps');
      eq(status.coverage.used, 15, 'coverage kept after upload');
      eq(status.uploadBusy, false, 'upload finished');
      eq(status.upload, null, 'no active upload');

      savedId = crypto.createHash('sha256').update(uploadGif).digest('hex').slice(0, 24);
      const stateFile = path.join(dataDir, 'state.json');
      check(fs.existsSync(stateFile), 'state.json exists');
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      eq(state.version, 7, 'state version');
      eq(state.saver.running, false, 'state saver running');
      eq(state.saver.intervalSec, 60, 'state saver interval');
      eq(state.saver.autoStart, true, 'state saver auto-start');
      eq(state.saver.idleMinutes, 2, 'state saver idle minutes');
      eq(state.saver.items.length, 0, 'state saver items');
      eq(state.gifId, savedId, 'state gifId');
      eq(state.gifName, 'Test Clip.gif', 'state gifName');
      eq(state.gifSize, uploadGif.length, 'state gifSize');
      eq(state.options.fit, 'fill', 'state fit');
      eq(state.options.gaps, true, 'state gaps');
      eq(state.options.speed, 1, 'state speed');
      const gifsDir = path.join(dataDir, 'gifs');
      eq(fs.readdirSync(gifsDir).join(','), `${savedId}.gif`, 'only the active GIF is kept');
      check(fs.readFileSync(path.join(gifsDir, `${savedId}.gif`)).equals(uploadGif), 'saved GIF bytes match upload');

      const savedSettings = host.log.slice(from).filter((m) => m.event === 'setGlobalSettings');
      check(savedSettings.some((m) => m.payload && m.payload.gifId === savedId), 'global settings hold the uploaded GIF');

      const keyCtx = 'run1-key-0-0';
      const imagesBefore = new Set(
        host.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx).map((m) => m.payload.image)
      );
      await waitUntil(() => {
        const now = new Set(host.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx).map((m) => m.payload.image));
        return now.size >= imagesBefore.size + 2;
      }, 3000, 'uploaded GIF animation');
      const latest = host.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx).pop();
      const png = decodeDataUrlPng(latest.payload.image);
      check(png.width === 144 && png.height === 144, 'uploaded GIF paints 144x144 tiles');
      const count = host.log.filter((m) => m.event === 'setImage' && m.context === keyCtx).length;
      check(count > 0, 'uploaded GIF sends key images');
    });

    await step('Invalid GIF upload fails without changing the active GIF', async () => {
      const junk = Buffer.from('this is not a gif');
      const doneMsg = await uploadViaPI(junk, 'notes.txt');
      const done = doneMsg.payload;
      eq(doneMsg.context, PI_ACTION_RUN1, 'failed uploadDone uses the panel action context');
      eq(done.ok, false, 'invalid upload rejected');
      check(/not a GIF/i.test(done.message || ''), 'invalid upload explains the problem');
      await sleep(80);
      const from = host.log.length;
      host.sendToPlugin({ type: 'getStatus' });
      const status = await host.waitForStatus(() => true, 'status after invalid upload', from, 5000);
      eq(status.gif.demo, false, 'still custom GIF');
      eq(status.gif.name, 'Test Clip.gif', 'active GIF unchanged');
      eq(status.uploadBusy, false, 'upload idle after failure');
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.gifId, savedId, 'saved state unchanged after failed upload');
      eq(fs.readdirSync(path.join(dataDir, 'gifs')).join(','), `${savedId}.gif`, 'no extra GIF file after failure');
    });

    await step('Screensaver playlist: rejects bad files and adds GIF, PNG and JPG', async () => {
      const stepFrom = host.log.length;
      const mediaDir = path.join(dataDir, 'media');
      // A non-media file is rejected.
      let done = (await uploadViaPI(Buffer.from('hello, not an image'), 'Notes.txt', 'playlist')).payload;
      eq(done.ok, false, 'non-media playlist upload rejected');
      check(/not a GIF, PNG, or JPEG/i.test(done.message || ''), 'non-media message names the supported formats');
      // Oversized file is rejected at uploadStart.
      let from = host.log.length;
      host.sendToPlugin({ type: 'uploadStart', uploadId: 'too-big-saver', name: 'Huge.png', size: 40 * 1024 * 1024, target: 'playlist' });
      const err = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'playlist oversize error', from, 3000
      );
      check(/This file is/.test(err.payload.message) && /32 MB/.test(err.payload.message), 'playlist oversize error mentions the file and 32 MB');
      // A PNG header with dimensions above 2048 is rejected before any pixel decode.
      const hugeHeader = Buffer.alloc(33);
      PNG_SIG.copy(hugeHeader, 0);
      hugeHeader.writeUInt32BE(13, 8); hugeHeader.write('IHDR', 12, 'ascii');
      hugeHeader.writeUInt32BE(4000, 16); hugeHeader.writeUInt32BE(16, 20);
      done = (await uploadViaPI(hugeHeader, 'Huge.png', 'playlist')).payload;
      eq(done.ok, false, 'oversized-dimension PNG rejected');
      check(/2048/.test(done.message || ''), 'dimension error states the 2048 limit');
      let status = await currentStatus();
      eq(status.screensaver.items.length, 0, 'rejected files never enter the playlist');
      eq(status.screensaver.active, false, 'screensaver stays off');
      eq(status.screensaver.running, false, 'screensaver not running');
      eq(fs.existsSync(mediaDir) ? fs.readdirSync(mediaDir).length : 0, 0, 'no media files saved for rejected uploads');

      // Add a GIF, a PNG and a JPEG.
      done = (await uploadViaPI(uploadGif, 'Loop Animation.gif', 'playlist')).payload;
      eq(done.ok, true, 'playlist GIF added');
      done = (await uploadViaPI(pngFixture, 'Blue Pattern.png', 'playlist')).payload;
      eq(done.ok, true, 'playlist PNG added');
      done = (await uploadViaPI(jpgFixture, 'Warm Photo.jpg', 'playlist')).payload;
      eq(done.ok, true, 'playlist JPG added');
      // A duplicate file is rejected by content hash.
      done = (await uploadViaPI(pngFixture, 'Blue Pattern.png', 'playlist')).payload;
      eq(done.ok, false, 'duplicate playlist upload rejected');
      check(/already in the screensaver playlist/i.test(done.message || ''), 'duplicate message');

      status = await currentStatus();
      const ss = status.screensaver;
      eq(ss.items.length, 3, 'playlist has 3 items');
      eq(ss.items.map((i) => i.name).join('|'), 'Loop Animation.gif|Blue Pattern.png|Warm Photo.jpg', 'playlist order');
      eq(ss.items.map((i) => i.format).join('|'), 'gif|png|jpeg', 'playlist formats');
      eq(ss.items.map((i) => i.kind).join('|'), 'gif|image|image', 'playlist kinds');
      eq(ss.items[0].id, gifItemId, 'GIF item id is the content hash');
      eq(ss.items[1].id, pngItemId, 'PNG item id is the content hash');
      eq(ss.items[2].id, jpgItemId, 'JPG item id is the content hash');
      eq(ss.items[0].frames, 12, 'GIF item frame count');
      eq(ss.items[0].durationMs, 1200, 'GIF item loop duration');
      eq(ss.items[1].width + 'x' + ss.items[1].height, '96x64', 'PNG item size');
      eq(ss.items[1].frames, 1, 'PNG item single frame');
      eq(ss.items[1].durationMs, 0, 'PNG item zero duration');
      eq(ss.items[2].width + 'x' + ss.items[2].height, '80x60', 'JPG item size');
      eq(ss.intervalSec, 60, 'default screensaver interval is 1 minute');
      eq(ss.active, false, 'screensaver off after uploads');
      eq(status.screensaver.idleArmed, true, 'idle timer is armed after playlist items are added');
      check(status.screensaver.idleRemainingMs > 0, 'idle countdown is running after playlist items are added');
      eq(status.gif.name, 'Test Clip.gif', 'main GIF stays active while adding playlist items');
      eq(status.gif.kind, 'gif', 'main GIF kind');
      checkPiRouting(host, PI_ACTION_RUN1, stepFrom, 'playlist uploads');

      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.version, 7, 'state version 7');
      eq(state.saver.wakeFadeMs, 0, 'state wake fade defaults to off');
      eq(state.saver.running, false, 'state saver not running');
      eq(state.saver.items.length, 3, 'state playlist count');
      eq(state.saver.items.map((i) => i.id).join(','), [gifItemId, pngItemId, jpgItemId].join(','), 'state playlist ids');
      eq(state.saver.items[2].width, 80, 'state item width');
      eq(fs.readdirSync(mediaDir).sort().join(','), [
        `${gifItemId}.gif`, `${jpgItemId}.jpg`, `${pngItemId}.png`,
      ].sort().join(','), 'media folder holds one file per playlist item');
      check(fs.readFileSync(path.join(mediaDir, `${pngItemId}.png`)).equals(pngFixture), 'saved PNG bytes match');
      check(fs.readFileSync(path.join(mediaDir, `${jpgItemId}.jpg`)).equals(jpgFixture), 'saved JPG bytes match');
      const savedSettings = host.log.slice(stepFrom).filter((m) => m.event === 'setGlobalSettings');
      check(savedSettings.some((m) => m.payload && m.payload.saver && m.payload.saver.items && m.payload.saver.items.length === 3), 'global settings hold the playlist');
    });

    await step('Screensaver options, reorder, remove and media cleanup', async () => {
      const stepFrom = host.log.length;
      const mediaDir = path.join(dataDir, 'media');
      let from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', intervalSec: 45 });
      const err = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'invalid interval error', from, 3000
      );
      check(/30 seconds, 1 minute/.test(err.payload.message), 'invalid interval explains the choices');
      let status = await currentStatus();
      eq(status.screensaver.intervalSec, 60, 'invalid interval leaves 60 s');

      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', intervalSec: 30 });
      status = await host.waitForStatus((s) => s.screensaver.intervalSec === 30, 'interval 30 status', from, 3000);
      eq(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).saver.intervalSec, 30, 'state interval 30');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', intervalSec: 60 });
      status = await host.waitForStatus((s) => s.screensaver.intervalSec === 60, 'interval 60 status', from, 3000);
      eq(status.screensaver.items.length, 3, 'changing interval keeps items');

      // Idle auto-start settings: 1-5 minutes and on/off.
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', idleMinutes: 9 });
      const idleErr = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'invalid idle minutes error', from, 3000
      );
      check(/1 to 5 minutes/.test(idleErr.payload.message), 'invalid idle time explains the 1-5 minute range');
      status = await currentStatus();
      eq(status.screensaver.idleMinutes, 2, 'invalid idle time leaves 2 minutes');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', autoStart: 'yes' });
      const autoErr = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'invalid auto-start value error', from, 3000
      );
      check(/Auto-start must be on or off/.test(autoErr.payload.message), 'invalid auto-start value is rejected');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', idleMinutes: 5 });
      status = await host.waitForStatus((s) => s.screensaver.idleMinutes === 5, 'idle 5 minutes status', from, 3000);
      eq(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).saver.idleMinutes, 5, 'state idle minutes 5');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', autoStart: false });
      status = await host.waitForStatus((s) => s.screensaver.autoStart === false, 'auto-start off status', from, 3000);
      eq(status.screensaver.idleArmed, false, 'no idle timer when auto-start is off');
      eq(status.screensaver.idleRemainingMs, 0, 'no idle countdown when auto-start is off');
      const offState = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(offState.saver.autoStart, false, 'state auto-start false');
      eq(offState.saver.idleMinutes, 5, 'state keeps idle minutes 5');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', autoStart: true, idleMinutes: 2 });
      status = await host.waitForStatus(
        (s) => s.screensaver.autoStart === true && s.screensaver.idleMinutes === 2,
        'auto-start back on status', from, 3000
      );
      eq(status.screensaver.idleArmed, true, 'idle timer armed again');
      check(status.screensaver.idleRemainingMs > 0, 'idle countdown restarts');

      // Screen-off time: any whole number of minutes from 0 (Never) to 1440, default 15.
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 1441 });
      const offErr = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'too long screen-off time error', from, 3000
      );
      check(/0 \(Never\) to 1440 minutes/.test(offErr.payload.message), 'too long screen-off time explains the range');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: -5 });
      const negErr = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'negative screen-off time error', from, 3000
      );
      check(/0 \(Never\) to 1440 minutes/.test(negErr.payload.message), 'negative screen-off time is rejected');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 7.5 });
      const fracErr = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
        'fractional screen-off time error', from, 3000
      );
      check(/0 \(Never\) to 1440 minutes/.test(fracErr.payload.message), 'fractional screen-off time is rejected');
      status = await currentStatus();
      eq(status.screensaver.screenOffMinutes, 15, 'invalid screen-off time leaves 15 minutes');
      eq(status.screensaver.maxScreenOffMinutes, 1440, 'maximum screen-off time is reported');
      eq(status.screensaver.displayOff, false, 'screen is on while the screensaver is off');
      eq(status.screensaver.screenOffInMs, 0, 'no screen-off countdown while the screensaver is off');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 45 });
      status = await host.waitForStatus((s) => s.screensaver.screenOffMinutes === 45, 'custom screen-off 45 minutes status', from, 3000);
      eq(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).saver.screenOffMinutes, 45, 'custom screen-off minutes 45 persisted');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 0 });
      status = await host.waitForStatus((s) => s.screensaver.screenOffMinutes === 0, 'screen-off never status', from, 3000);
      eq(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).saver.screenOffMinutes, 0, 'state screen-off minutes 0');
      from = host.log.length;
      host.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 15 });
      status = await host.waitForStatus((s) => s.screensaver.screenOffMinutes === 15, 'screen-off back to 15 status', from, 3000);
      eq(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).saver.screenOffMinutes, 15, 'state screen-off minutes back to 15');

      // Reorder: move JPG up, then GIF down and back up.
      from = host.log.length;
      host.sendToPlugin({ type: 'moveSaverItem', id: jpgItemId, direction: 'up' });
      await host.waitForStatus((s) => s.screensaver.items.map((i) => i.id).join(',') === [gifItemId, jpgItemId, pngItemId].join(','), 'jpg moved up', from, 3000);
      from = host.log.length;
      host.sendToPlugin({ type: 'moveSaverItem', id: gifItemId, direction: 'down' });
      await host.waitForStatus((s) => s.screensaver.items.map((i) => i.id).join(',') === [jpgItemId, gifItemId, pngItemId].join(','), 'gif moved down', from, 3000);
      from = host.log.length;
      host.sendToPlugin({ type: 'moveSaverItem', id: gifItemId, direction: 'up' });
      await host.waitForStatus((s) => s.screensaver.items.map((i) => i.id).join(',') === [gifItemId, jpgItemId, pngItemId].join(','), 'gif moved up', from, 3000);
      // No-op moves and unknown ids keep the order.
      from = host.log.length;
      host.sendToPlugin({ type: 'moveSaverItem', id: gifItemId, direction: 'up' });
      await host.waitForStatus((s) => s.screensaver.items[0].id === gifItemId, 'top move no-op status', from, 3000);
      from = host.log.length;
      host.sendToPlugin({ type: 'moveSaverItem', id: 'ffffffffffffffffffffffff', direction: 'down' });
      await host.waitForStatus((s) => s.screensaver.items.length === 3, 'unknown move no-op status', from, 3000);

      // Remove the PNG, then add it again at the end: GIF, JPG, PNG.
      from = host.log.length;
      host.sendToPlugin({ type: 'removeSaverItem', id: pngItemId });
      status = await host.waitForStatus(
        (s) => s.screensaver.items.length === 2 && s.screensaver.items[0].id === gifItemId && s.screensaver.items[1].id === jpgItemId,
        'png removed', from, 3000
      );
      eq(fs.readdirSync(mediaDir).sort().join(','), [`${gifItemId}.gif`, `${jpgItemId}.jpg`].sort().join(','), 'removed PNG file is pruned from disk');
      eq(status.gif.name, 'Test Clip.gif', 'main GIF unaffected by playlist remove');
      check(fs.existsSync(path.join(dataDir, 'gifs', `${savedId}.gif`)), 'main GIF file untouched by media prune');
      from = host.log.length;
      host.sendToPlugin({ type: 'removeSaverItem', id: 'ffffffffffffffffffffffff' });
      await host.waitForStatus((s) => s.screensaver.items.length === 2, 'unknown remove no-op status', from, 3000);
      const readd = (await uploadViaPI(pngFixture, 'Blue Pattern.png', 'playlist')).payload;
      eq(readd.ok, true, 'removed PNG can be added again');
      status = await currentStatus();
      eq(status.screensaver.items.map((i) => i.format).join(','), 'gif,jpeg,png', 're-added item goes to the end');
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.saver.items.map((i) => i.id).join(','), [gifItemId, jpgItemId, pngItemId].join(','), 'reorder and re-add persisted');
      checkPiRouting(host, PI_ACTION_RUN1, stepFrom, 'playlist edits');
    });

    await step('Start screensaver: loops GIF, JPG and PNG, wraps, and keys paint stills', async () => {
      const stepFrom = host.log.length;
      host.sendToPlugin({ type: 'startScreensaver' });
      const first = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.phase === 'ready' && s.screensaver.index === 0 &&
          s.screensaver.currentId === gifItemId && s.gif && s.gif.kind === 'gif' && s.gif.name === 'Loop Animation.gif',
        'screensaver item 1 ready', stepFrom, 10000
      );
      eq(first.screensaver.running, true, 'screensaver running');
      eq(first.screensaver.items.length, 3, 'three playlist items');
      eq(first.canPause, false, 'pause is disabled during the screensaver');
      eq(first.paused, false, 'not paused during screensaver');
      check(first.screensaver.nextChangeMs > 0, 'next change countdown is running');
      eq(first.screensaver.idleArmed, false, 'idle timer stops while the screensaver runs');
      eq(first.screensaver.pressCount, 0, 'panel start does not count as a deck press');
      eq(first.screensaver.pressesToStop, 2, 'two deck presses stop the screensaver');
      eq(first.screensaver.fullDeckProfile, false, '15 of 15 own keys need no profile switch');
      eq(first.screensaver.profileTakeover, 'off', 'profile takeover stays off with 15 of 15 own keys');
      eq(first.screensaver.autoStartBlocked, false, 'auto-start is not blocked');
      eq(host.log.slice(stepFrom).filter((m) => m.event === 'switchToProfile').length, 0, 'full key coverage does not switch profiles');
      const fullReg = host.log.slice(stepFrom).filter((m) => m.event === 'registrationScreenSaverEvent');
      eq(fullReg.length, 0, 'a full 15-key deck does not register for host screensaver events');
      eq(host.log.slice(stepFrom).filter((m) => m.event === 'setBackground').length, 0, 'no host background layer is used');
      eq(first.main.name, 'Test Clip.gif', 'main GIF remembered while screensaver plays');
      eq(first.main.demo, false, 'main GIF is the custom GIF');
      const state1 = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state1.saver.running, true, 'running flag saved to disk');
      eq(state1.saver.intervalSec, 60, 'real interval stays 1 minute in state');
      const batch1 = await waitUntil(() => findFullFrameBatch(host, stepFrom, 'run1'), 6000, 'screensaver GIF paint batch');
      check(batch1.every((m) => decodeDataUrlPng(m.payload.image).width === 144), 'screensaver GIF tiles 144x144');
      eq(new Set(batch1.map((m) => m.payload.image)).size, 15, 'screensaver GIF paints 15 distinct tiles');

      // Pause is ignored while the screensaver runs.
      const pauseFrom = host.log.length;
      host.sendToPlugin({ type: 'togglePause' });
      await sleep(120);
      const afterPause = await currentStatus();
      eq(afterPause.paused, false, 'togglePause ignored during screensaver');
      eq(afterPause.screensaver.active, true, 'still in screensaver after pause attempt');

      // Item 2: JPEG still.
      const second = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.phase === 'ready' && s.screensaver.index === 1 &&
          s.screensaver.currentId === jpgItemId && s.gif && s.gif.kind === 'image' && s.gif.format === 'jpeg' && s.gif.name === 'Warm Photo.jpg',
        'screensaver item 2 ready', pauseFrom, 7000
      );
      eq(second.gif.frames, 1, 'JPEG is one still frame');
      eq(second.gif.durationMs, 0, 'JPEG has no animation duration');
      eq(second.gif.width + 'x' + second.gif.height, '80x60', 'JPEG status dimensions');
      check(second.screensaver.nextChangeMs > 0, 'countdown resets for item 2');
      const batch2 = await waitUntil(() => findFullFrameBatch(host, pauseFrom, 'run1'), 6000, 'screensaver JPEG paint batch');
      eq(new Set(batch2.map((m) => m.payload.image)).size, 15, 'JPEG paints 15 distinct tiles');
      const stillFrom = host.log.length;
      await sleep(300);
      eq(host.log.slice(stillFrom).filter((m) => m.event === 'setImage' && isKeyContext(m.context)).length, 0, 'still image does not animate between intervals');

      // Item 3: PNG still.
      const third = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.phase === 'ready' && s.screensaver.index === 2 &&
          s.screensaver.currentId === pngItemId && s.gif && s.gif.kind === 'image' && s.gif.format === 'png' && s.gif.name === 'Blue Pattern.png',
        'screensaver item 3 ready', stillFrom, 7000
      );
      eq(third.gif.frames, 1, 'PNG is one still frame');
      const batch3 = await waitUntil(() => findFullFrameBatch(host, stillFrom, 'run1'), 6000, 'screensaver PNG paint batch');
      eq(new Set(batch3.map((m) => m.payload.image)).size, 15, 'PNG paints 15 distinct tiles');

      // Wrap back to item 1 and keep going.
      const fourth = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.phase === 'ready' && s.screensaver.index === 0 &&
          s.screensaver.currentId === gifItemId && s.gif && s.gif.kind === 'gif',
        'screensaver wrapped to item 1', stillFrom, 8000
      );
      eq(fourth.screensaver.running, true, 'still running after wrap');
      checkPiRouting(host, PI_ACTION_RUN1, stepFrom, 'screensaver loop');
    });

    await step('Double-click stops the screensaver and returns to the main GIF', async () => {
      // One click: counted, screensaver stays on. A slow second click is not a double-click.
      let from = host.log.length;
      host.send({
        event: 'keyUp', action: TILE_UUID, context: 'run1-key-3-2',
        payload: { settings: {}, coordinates: { column: 3, row: 2 } },
      });
      let status = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.screensaver.pressCount === 1,
        'first click counted', from, 3000
      );
      eq(status.screensaver.running, true, 'one click keeps the screensaver running');
      eq(status.screensaver.items.length, 3, 'playlist still active after one click');
      eq(status.screensaver.doublePressMs, 700, 'double-click window is 700 ms');
      check(status.screensaver.nextChangeMs > 0, 'saver countdown still running after one click');
      eq(JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8')).saver.running, true, 'one click keeps running=true');
      // A second signal from the same physical press (different source) must not count again.
      host.send({
        event: 'keyUpCord', device: 'CN001V3Device',
        payload: { coordinates: { x: 3, y: 2 }, size: { width: 144, height: 144 } },
        isInMultiAction: false,
      });
      await sleep(80);
      let stillOn = await currentStatus();
      eq(stillOn.screensaver.pressCount, 1, 'duplicate wake signal from one click is ignored');
      eq(stillOn.screensaver.active, true, 'screensaver stays on after a duplicate signal');
      status = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.screensaver.pressCount === 0,
        'press count resets after the double-click window', from, 3000
      );
      eq(status.screensaver.running, true, 'a second click after 700 ms keeps the screensaver running');
      check(status.screensaver.nextChangeMs > 0, 'saver countdown still running after the window');
      // Real double-click: two keyUp clicks 150 ms apart stop the screensaver.
      from = host.log.length;
      host.send({
        event: 'keyUp', action: TILE_UUID, context: 'run1-key-3-2',
        payload: { settings: {}, coordinates: { column: 3, row: 2 } },
      });
      await host.waitForStatus((s) => s.screensaver.pressCount === 1, 'double-click first click', from, 3000);
      await sleep(150);
      from = host.log.length;
      host.send({
        event: 'keyUp', action: TILE_UUID, context: 'run1-key-1-0',
        payload: { settings: {}, coordinates: { column: 1, row: 0 } },
      });
      status = await host.waitForStatus(
        (s) => s.screensaver.active === false && s.phase === 'ready' && s.gif && s.gif.name === 'Test Clip.gif' && s.gif.kind === 'gif',
        'main GIF restored after double-click', from, 10000
      );
      eq(status.gif.demo, false, 'custom main GIF restored');
      eq(status.gif.frames, 12, 'main GIF frames');
      eq(status.screensaver.running, false, 'screensaver stopped and saved off');
      eq(status.screensaver.pressCount, 0, 'press count clears after stop');
      eq(status.screensaver.items.length, 3, 'playlist kept after wake');
      eq(status.screensaver.index, -1, 'no active playlist index when off');
      eq(status.screensaver.nextChangeMs, 0, 'countdown cleared');
      eq(status.paused, false, 'not paused after wake');
      eq(status.canPause, true, 'pause is available again');
      eq(status.screensaver.idleArmed, true, 'idle auto-start timer arms after the stop');
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.saver.running, false, 'wake persisted running=false');
      eq(state.saver.items.length, 3, 'wake keeps playlist on disk');
      const wakeBatch = await waitUntil(() => findFullFrameBatch(host, from, 'run1'), 6000, 'main GIF repaint after wake');
      eq(new Set(wakeBatch.map((m) => m.payload.image)).size, 15, 'main GIF repaints 15 distinct tiles');
      // Wait longer than the test interval: the screensaver must not restart by itself.
      await sleep(SAVER_TEST_MS + 300);
      const after = await currentStatus();
      eq(after.screensaver.active, false, 'screensaver stays off after wake');
      eq(after.screensaver.running, false, 'screensaver does not auto-resume');
      eq(after.gif.name, 'Test Clip.gif', 'main GIF stays active');
      // Pause and resume now come from the panel button.
      let pressFrom = host.log.length;
      host.sendToPlugin({ type: 'togglePause' });
      const paused = await host.waitForStatus((s) => s.paused === true, 'pause after screensaver', pressFrom, 3000);
      eq(paused.screensaver.active, false, 'pause does not start the screensaver');
      pressFrom = host.log.length;
      host.sendToPlugin({ type: 'togglePause' });
      await host.waitForStatus((s) => s.paused === false, 'resume after screensaver', pressFrom, 3000);
    });

    await step('Edit the playlist while the screensaver runs; Stop returns to the main GIF', async () => {
      const mediaDir = path.join(dataDir, 'media');
      let from = host.log.length;
      host.sendToPlugin({ type: 'startScreensaver' });
      let status = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.phase === 'ready' && s.screensaver.index === 0 &&
          s.screensaver.currentId === gifItemId && s.screensaver.items.length === 3,
        'screensaver restarted', from, 10000
      );
      // Remove the item that is on screen: the next item takes its place.
      from = host.log.length;
      host.sendToPlugin({ type: 'removeSaverItem', id: gifItemId });
      status = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.phase === 'ready' && s.screensaver.items.length === 2 &&
          s.screensaver.index === 0 && s.screensaver.currentId === jpgItemId && s.gif && s.gif.name === 'Warm Photo.jpg',
        'next item after removing the current one', from, 10000
      );
      eq(status.screensaver.running, true, 'still running after removing the current item');
      eq(status.screensaver.items.map((i) => i.id).join(','), [jpgItemId, pngItemId].join(','), 'remaining playlist order');
      eq(fs.readdirSync(mediaDir).sort().join(','), [`${jpgItemId}.jpg`, `${pngItemId}.png`].sort().join(','), 'removed GIF is pruned from media folder only');
      check(fs.existsSync(path.join(dataDir, 'gifs', `${savedId}.gif`)), 'main GIF file stays after playlist prune');

      // Move the other item up: the current item stays on screen but changes index.
      from = host.log.length;
      host.sendToPlugin({ type: 'moveSaverItem', id: pngItemId, direction: 'up' });
      status = await host.waitForStatus(
        (s) => s.screensaver.items.map((i) => i.id).join(',') === [pngItemId, jpgItemId].join(',') &&
          s.screensaver.currentId === jpgItemId && s.screensaver.index === 1 && s.screensaver.active === true,
        'current item keeps playing after move', from, 3000
      );
      check(status.screensaver.nextChangeMs > 0, 'countdown continues after move');
      from = host.log.length;
      host.sendToPlugin({ type: 'moveSaverItem', id: pngItemId, direction: 'down' });
      status = await host.waitForStatus(
        (s) => s.screensaver.items.map((i) => i.id).join(',') === [jpgItemId, pngItemId].join(',') &&
          s.screensaver.currentId === jpgItemId && s.screensaver.index === 0,
        'order restored while current item plays', from, 3000
      );

      // The timer keeps looping after the edits: next item, then wrap.
      const loopFrom = host.log.length;
      await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 1 &&
          s.screensaver.currentId === pngItemId && s.gif && s.gif.format === 'png',
        'advance after edits', loopFrom, 7000
      );
      await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 0 &&
          s.screensaver.currentId === jpgItemId && s.gif && s.gif.format === 'jpeg',
        'wrap after edits', loopFrom, 8000
      );

      // Stop button.
      from = host.log.length;
      host.sendToPlugin({ type: 'stopScreensaver' });
      status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver.active === false && s.screensaver.items.length === 2 &&
          s.gif && s.gif.name === 'Test Clip.gif' && s.gif.kind === 'gif',
        'stopped screensaver status', from, 10000
      );
      eq(status.screensaver.running, false, 'stop saves running=false');
      eq(status.paused, false, 'main GIF not paused after stop');
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.saver.running, false, 'stop persisted');
      eq(state.saver.items.length, 2, 'playlist kept after stop');
      await sleep(SAVER_TEST_MS + 300);
      const stillOff = await currentStatus();
      eq(stillOff.screensaver.active, false, 'screensaver stays off after stop');
      eq(stillOff.gif.name, 'Test Clip.gif', 'main stays after stop');

      // Start again so the restart test can check that a running screensaver resumes.
      from = host.log.length;
      host.sendToPlugin({ type: 'startScreensaver' });
      await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.running === true &&
          s.screensaver.currentId === jpgItemId && s.screensaver.items.length === 2,
        'screensaver ready for restart', from, 10000
      );
    });

    await step('Restart restores saved state and resumes the running screensaver', async () => {
      const preRestartState = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(preRestartState.version, 7, 'state before restart is version 7');
      eq(preRestartState.saver.running, true, 'state before restart has saver running');
      host.closePi(PI_ACTION_RUN1);
      await sleep(40);
      await stopChild(child);
      const restartFrom = host.log.length;
      child = spawnPlugin({ pluginDir, dataDir, tmpRoot, host, saverMs: SAVER_TEST_MS, idleMs: 3600000 });
      await host.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin after restart', restartFrom, 8000);
      await host.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings after restart', restartFrom, 3000);
      host.sendGlobalSettings({});
      const appearFrom = host.log.length;
      host.openPi(PI_ACTION_RUN2);
      const pushed = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.context === PI_ACTION_RUN2 &&
          m.payload && m.payload.type === 'status',
        'status pushed to the restarted panel', appearFrom, 5000
      );
      eq(pushed.context, PI_ACTION_RUN2, 'restarted panel gets replies on its own action context');
      host.sendToPlugin({ type: 'getStatus' });
      const status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver && s.screensaver.active === true && s.screensaver.running === true &&
          s.screensaver.items.length === 2 && s.screensaver.index === 0 && s.screensaver.currentId === jpgItemId &&
          s.gif && s.gif.kind === 'image' && s.gif.format === 'jpeg' && s.gif.name === 'Warm Photo.jpg',
        'resumed screensaver status', restartFrom, 40000
      );
      checkPiRouting(host, PI_ACTION_RUN2, appearFrom, 'restarted panel');
      eq(status.screensaver.items.map((i) => i.name).join('|'), 'Warm Photo.jpg|Blue Pattern.png', 'restored playlist names');
      eq(status.gif.width + 'x' + status.gif.height, '80x60', 'resumed image size');
      eq(status.main.name, 'Test Clip.gif', 'saved main GIF remembered while resuming');
      eq(status.main.demo, false, 'main GIF is custom after restart');
      eq(status.options.fit, 'fill', 'restored fit');
      eq(status.options.gaps, true, 'restored gaps');
      eq(status.options.speed, 1, 'restored speed');
      check(
        host.log.slice(restartFrom).some((m) => m.event === 'setGlobalSettings' && m.payload && m.payload.gifId === savedId && m.payload.saver && m.payload.saver.running === true),
        'disk state is pushed back into global settings'
      );

      const from = host.log.length;
      appearRun(host, 'run2', infoContexts);
      const full = await host.waitForStatus((s) => s.coverage.used === 15 && s.screensaver && s.screensaver.active === true, 'coverage after restart', from, 8000);
      eq(full.coverage.missing.length, 0, 'coverage complete after restart');
      const batch = await waitUntil(() => findFullFrameBatch(host, from, 'run2'), 6000, '15-key batch after restart');
      const images = batch.map((m) => m.payload.image);
      for (const url of images) {
        const png = decodeDataUrlPng(url);
        check(png.width === 144 && png.height === 144, 'restored tile is 144x144');
      }
      eq(new Set(images).size, 15, '15 distinct restored tiles');
      for (const ctx of infoContexts) {
        eq(host.log.filter((m) => m.event === 'setImage' && m.context === ctx).length, 0, `info slot untouched after restart (${ctx})`);
      }
    });

    await step('Removing the last playlist item stops the screensaver; main upload stops it too', async () => {
      const mediaDir = path.join(dataDir, 'media');
      // Remove the current image: the PNG is next.
      let from = host.log.length;
      host.sendToPlugin({ type: 'removeSaverItem', id: jpgItemId });
      let status = await host.waitForStatus(
        (s) => s.screensaver.active === true && s.phase === 'ready' && s.screensaver.items.length === 1 &&
          s.screensaver.index === 0 && s.screensaver.currentId === pngItemId && s.gif && s.gif.name === 'Blue Pattern.png',
        'PNG remains after removing JPEG', from, 10000
      );
      eq(status.screensaver.running, true, 'still running with one item');
      // Remove the last item: screensaver stops and the main GIF returns.
      from = host.log.length;
      host.sendToPlugin({ type: 'removeSaverItem', id: pngItemId });
      status = await host.waitForStatus(
        (s) => s.screensaver.active === false && s.phase === 'ready' && s.screensaver.items.length === 0 &&
          s.gif && s.gif.name === 'Test Clip.gif' && s.gif.kind === 'gif',
        'empty playlist stops screensaver', from, 10000
      );
      eq(status.screensaver.running, false, 'empty playlist saves running=false');
      eq(status.screensaver.index, -1, 'no playlist index when empty');
      check(fs.existsSync(path.join(dataDir, 'gifs', `${savedId}.gif`)), 'main GIF kept after empty playlist');
      eq(fs.readdirSync(mediaDir).length, 0, 'media folder empty after removing all items');
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.saver.running, false, 'empty playlist persisted');
      eq(state.saver.items.length, 0, 'empty playlist items persisted');
      await sleep(SAVER_TEST_MS + 300);
      const stillOff = await currentStatus();
      eq(stillOff.screensaver.active, false, 'screensaver stays off with an empty playlist');

      // Add one image, start the screensaver, then upload a main GIF: the saver stops.
      let done = (await uploadViaPI(pngFixture, 'Blue Pattern.png', 'playlist')).payload;
      eq(done.ok, true, 'image added back');
      from = host.log.length;
      host.sendToPlugin({ type: 'startScreensaver' });
      await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 0 &&
          s.screensaver.currentId === pngItemId && s.gif && s.gif.format === 'png',
        'single-item screensaver ready', from, 10000
      );
      from = host.log.length;
      done = (await uploadViaPI(uploadGif, 'Test Clip.gif', 'main')).payload;
      eq(done.ok, true, 'main GIF upload while screensaver runs');
      status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver.active === false && s.screensaver.items.length === 1 &&
          s.gif && s.gif.demo === false && s.gif.name === 'Test Clip.gif' && s.gif.frames === 12,
        'main upload stops screensaver', from, 40000
      );
      eq(status.screensaver.running, false, 'main upload saves running=false');
      eq(status.gif.kind, 'gif', 'uploaded main is a GIF');
      const afterUpload = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(afterUpload.saver.running, false, 'state running=false after main upload');
      eq(afterUpload.saver.items.length, 1, 'playlist kept after main upload');
      check(fs.existsSync(path.join(mediaDir, `${pngItemId}.png`)), 'playlist image kept after main upload');
      eq(fs.readdirSync(path.join(dataDir, 'gifs')).join(','), `${savedId}.gif`, 'main GIF folder has only the active GIF');
      await sleep(SAVER_TEST_MS + 300);
      const stillMain = await currentStatus();
      eq(stillMain.screensaver.active, false, 'main GIF keeps playing while screensaver stays off');

      // Start the screensaver again for the demo-switch step.
      from = host.log.length;
      host.sendToPlugin({ type: 'startScreensaver' });
      await host.waitForStatus(
        (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.running === true &&
          s.screensaver.currentId === pngItemId,
        'screensaver ready for demo switch', from, 10000
      );
    });

    await step('Use demo stops the screensaver, switches to demo, removes the saved GIF, and is idempotent', async () => {
      const stepFrom = host.log.length;
      let from = host.log.length;
      host.sendToPlugin({ type: 'useDemo' });
      const done = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'demoDone',
        'demoDone', from, 40000
      );
      eq(done.payload.ok, true, 'demoDone ok');
      const status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.demo === true && s.gif.frames === 48 && s.options.fit === 'fill' && s.options.gaps === true &&
          s.screensaver && s.screensaver.active === false && s.screensaver.running === false && s.screensaver.items.length === 1,
        'demo status after switch', from, 40000
      );
      eq(status.gif.name, 'Demo animation', 'demo name');
      eq(status.paused, false, 'not paused after demo switch');
      eq(status.screensaver.items[0].id, pngItemId, 'demo switch keeps the playlist item');
      eq(fs.readdirSync(path.join(dataDir, 'gifs')).length, 0, 'saved GIF pruned after switching to demo');
      check(fs.existsSync(path.join(dataDir, 'media', `${pngItemId}.png`)), 'playlist image kept after demo switch');
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.gifId, '', 'state cleared to demo');
      eq(state.saver.running, false, 'demo switch saves saver running=false');
      eq(state.saver.items.length, 1, 'demo switch keeps playlist in state');

      const batch = await waitUntil(() => findFullFrameBatch(host, from, 'run2'), 5000, 'demo repaint batch');
      eq(new Set(batch.map((m) => m.payload.image)).size, 15, 'demo repaints 15 distinct tiles');

      from = host.log.length;
      host.sendToPlugin({ type: 'useDemo' });
      const again = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'demoDone',
        'second demoDone', from, 5000
      );
      eq(again.payload.ok, true, 'repeated useDemo returns ok');
      checkPiRouting(host, PI_ACTION_RUN2, stepFrom, 'demo switch');
    });

    await step('Panel close aborts a pending upload; reopening routes replies to the new panel', async () => {
      // Start an upload, then close the settings panel before any chunk arrives.
      let from = host.log.length;
      host.sendToPlugin({ type: 'uploadStart', uploadId: 'abandoned-upload', name: 'Abandoned.gif', size: 4096 });
      await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.context === PI_ACTION_RUN2 &&
          m.payload && m.payload.type === 'uploadReady' && m.payload.uploadId === 'abandoned-upload',
        'uploadReady before panel close', from, 3000
      );
      // Let the status broadcast that follows uploadReady arrive while the panel is open.
      await sleep(100);
      host.closePi(PI_ACTION_RUN2);
      await sleep(120);

      // With no panel open, no PI messages may be sent (the closed context is gone).
      const afterClose = host.log.length;
      host.sendToPlugin({ type: 'getStatus' });
      await sleep(250);
      eq(piMessages(host, afterClose).length, 0, 'no PI messages while the panel is closed');
      eq(host.piRoutingErrors.length, 0, 'no replies routed to the closed panel context');

      // Reopening with a new action context must immediately receive a clean state.
      const reopenFrom = host.log.length;
      host.openPi(PI_ACTION_REOPEN);
      const pushed = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.context === PI_ACTION_REOPEN &&
          m.payload && m.payload.type === 'status',
        'status pushed to the reopened panel', reopenFrom, 3000
      );
      eq(pushed.payload.phase, 'ready', 'playback ready after reopening the panel');
      eq(pushed.payload.upload, null, 'abandoned upload cleared when the panel closed');
      eq(pushed.payload.uploadBusy, false, 'panel unlocked after the abandoned upload');
      eq(pushed.payload.coverage.used, 15, 'coverage kept after reopening the panel');
      eq(pushed.payload.gif.demo, true, 'demo still active after reopening the panel');
      eq(pushed.payload.screensaver.active, false, 'screensaver still off after reopening the panel');
      eq(pushed.payload.screensaver.items.length, 1, 'playlist kept after reopening the panel');
      eq(pushed.payload.screensaver.items[0].id, pngItemId, 'playlist item kept after reopening the panel');
      eq(pushed.payload.screensaver.idleArmed, true, 'idle timer arms again after the aborted upload');
      check(pushed.payload.screensaver.idleRemainingMs > 0, 'idle countdown runs again after the aborted upload');
      eq(pushed.payload.screensaver.autoStartBlocked, false, 'auto-start is not blocked by an aborted upload');

      from = host.log.length;
      host.sendToPlugin({ type: 'getStatus' });
      const reply = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.context === PI_ACTION_REOPEN &&
          m.payload && m.payload.type === 'status',
        'status reply to the reopened panel', from, 3000
      );
      eq(reply.context, PI_ACTION_REOPEN, 'reopened panel replies use its action-instance context');
      checkPiRouting(host, PI_ACTION_REOPEN, reopenFrom, 'reopened panel');
    });

    await step('Closing the host WebSocket shuts the plugin down cleanly', async () => {
      await host.stop();
      const exit = await waitExit(child, 6000);
      eq(exit.code, 0, 'plugin exit code');
      child = null;
      const logFile = path.join(pluginDir, 'plugin', 'log', 'plugin.log');
      check(fs.existsSync(logFile), 'plugin log exists');
      const logText = fs.readFileSync(logFile, 'utf8');
      check(!/Uncaught exception/.test(logText), 'log has no uncaught exceptions');
      check(!/Unhandled rejection/.test(logText), 'log has no unhandled rejections');
      check(/Ready: Demo animation/.test(logText), 'log shows demo prepared');
      check(/Uploaded GIF: Test Clip\.gif/.test(logText), 'log shows uploaded GIF');
      check(/Added to screensaver playlist: Loop Animation\.gif/.test(logText), 'log shows playlist GIF upload');
      check(/Added to screensaver playlist: Blue Pattern\.png/.test(logText), 'log shows playlist image upload');
      check(/Ready: Screensaver 1\/3: Loop Animation\.gif \(GIF 200x112, 12 frames/.test(logText), 'log shows screensaver GIF ready');
      check(/Ready: Screensaver 2\/3: Warm Photo\.jpg \(image 80x60, 1 frame/.test(logText), 'log shows screensaver still image ready');
      check(/saved state: screensaver \(2 playlist items\)/.test(logText), 'log shows resumed screensaver on restart');
      check(/Ready: Screensaver 1\/2: Warm Photo\.jpg \(image 80x60, 1 frame/.test(logText), 'log shows restored screensaver item after restart');
      eq(host.protocolError, null, 'no WebSocket protocol errors during the run');
      eq(host.piRoutingErrors.length, 0, 'no misrouted PI messages in the whole run');

      // Final frames must flush before the socket closes (for a shutdown restore).
      const { WSClient } = require('../src/plugin/ws-client.js');
      const flushHost = new MockHost();
      await flushHost.start();
      try {
        let flushClosed = false;
        const flushClient = new WSClient(flushHost.port, '127.0.0.1', {
          onOpen: () => {
            flushClient.send(JSON.stringify({ event: 'switchToProfile', context: PLUGIN_UUID, device: 'CN001V3Device', payload: { profile: '' } }));
            flushClient.closeAfterFlush(250, () => { flushClosed = true; });
          },
          onClose: () => {},
        });
        flushClient.connect();
        await waitUntil(() => flushClosed, 3000, 'flush close callback');
        check(flushHost.log.some((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === ''), 'a frame sent before closeAfterFlush reaches the host');
        eq(flushHost.protocolError, null, 'no protocol errors on the flush connection');
      } finally {
        await flushHost.stop();
      }
    });

    await step('Version 1 state migrates; a full 200-item playlist rejects new items', async () => {
      const legacyDir = path.join(tmpRoot, 'legacyData');
      const legacyGifs = path.join(legacyDir, 'gifs');
      fs.mkdirSync(legacyGifs, { recursive: true });
      fs.writeFileSync(path.join(legacyGifs, `${savedId}.gif`), uploadGif);
      const legacyState = {
        version: 1,
        gifId: savedId,
        gifName: 'Legacy Clip.gif',
        gifSize: uploadGif.length,
        options: { fit: 'fit', gaps: false, speed: 1.5 },
      };
      fs.writeFileSync(path.join(legacyDir, 'state.json'), JSON.stringify(legacyState));
      const legacyHost = new MockHost();
      await legacyHost.start();
      try {
        const from = legacyHost.log.length;
        let legacyChild = spawnPlugin({ pluginDir, dataDir: legacyDir, tmpRoot, host: legacyHost, saverMs: SAVER_TEST_MS, idleMs: 3600000 });
        try {
          await legacyHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin legacy', from, 8000);
          await legacyHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings legacy', from, 3000);
          legacyHost.sendGlobalSettings(legacyState);
          const appearFrom = legacyHost.log.length;
          legacyHost.openPi('pi-legacy-1');
          legacyHost.sendToPlugin({ type: 'getStatus' });
          const status = await legacyHost.waitForStatus(
            (s) => s.phase === 'ready' && s.gif && s.gif.name === 'Legacy Clip.gif' && s.options.fit === 'fit' && s.options.gaps === false && s.options.speed === 1.5,
            'legacy GIF restored', appearFrom, 10000
          );
          eq(status.version, '1.8.0', 'legacy status version');
          eq(status.gif.demo, false, 'legacy GIF kept');
          eq(status.gif.frames, 12, 'legacy GIF frames');
          eq(status.gif.durationMs, 12 * Math.max(33, Math.round(100 / 1.5)), 'legacy speed applied');
          eq(status.screensaver.active, false, 'legacy saver off');
          eq(status.screensaver.items.length, 0, 'legacy playlist empty');
          eq(status.screensaver.intervalSec, 60, 'legacy saver default interval');
          eq(status.screensaver.autoStart, true, 'legacy saver gets auto-start on');
          eq(status.screensaver.idleMinutes, 2, 'legacy saver gets a 2 minute idle time');
          eq(status.screensaver.screenOffMinutes, 15, 'legacy saver gets a 15 minute screen-off time');
          eq(status.screensaver.fadeMs, 500, 'legacy saver gets a 0.5 second fade time');
          eq(status.screensaver.wakeFadeMs, 0, 'legacy saver gets wake fade off');
          eq(status.screensaver.fadeChoices.join(','), '0,250,500,1000,2000', 'fade choices are reported');
          checkPiRouting(legacyHost, 'pi-legacy-1', appearFrom, 'legacy panel');
          check(
            legacyHost.log.slice(from).some((m) => m.event === 'setGlobalSettings' && m.payload && m.payload.version === 7 &&
              m.payload.gifId === savedId && m.payload.saver && Array.isArray(m.payload.saver.items)),
            'version 1 global settings upgraded to version 7'
          );
          const disk = JSON.parse(fs.readFileSync(path.join(legacyDir, 'state.json'), 'utf8'));
          eq(disk.version, 7, 'legacy state.json upgraded to version 7');
          eq(disk.gifId, savedId, 'legacy state gifId kept');
          eq(disk.options.speed, 1.5, 'legacy state speed kept');
          eq(disk.options.fit, 'fit', 'legacy state fit kept');
          eq(disk.saver.items.length, 0, 'legacy state playlist empty');
          eq(disk.saver.autoStart, true, 'legacy state gets auto-start on');
          eq(disk.saver.idleMinutes, 2, 'legacy state gets a 2 minute idle time');
          eq(disk.saver.screenOffMinutes, 15, 'legacy state gets a 15 minute screen-off time');
          eq(disk.saver.fadeMs, 500, 'legacy state gets a 0.5 second fade time');
          eq(disk.saver.wakeFadeMs, 0, 'legacy state gets wake fade off');
          eq(fs.readdirSync(path.join(legacyDir, 'gifs')).join(','), `${savedId}.gif`, 'legacy GIF file kept');
        } finally {
          try { legacyHost.closePi('pi-legacy-1'); } catch (_) { /* ignore */ }
          await stopChild(legacyChild);
        }

        // Fill the playlist to the 200-item cap, restart, then try to add one more.
        const mediaDir = path.join(legacyDir, 'media');
        fs.mkdirSync(mediaDir, { recursive: true });
        const items = [];
        for (let i = 0; i < 200; i++) {
          const id = crypto.createHash('sha256').update('cap-item-' + i).digest('hex').slice(0, 24);
          const buf = Buffer.concat([pngFixture, Buffer.from('cap-' + i)]);
          fs.writeFileSync(path.join(mediaDir, `${id}.png`), buf);
          items.push({
            id, name: 'Cap ' + i + '.png', kind: 'image', format: 'png', size: buf.length,
            width: 96, height: 64, frames: 1, durationMs: 0,
          });
        }
        const fullState = {
          version: 2, gifId: savedId, gifName: 'Legacy Clip.gif', gifSize: uploadGif.length,
          options: { fit: 'fit', gaps: false, speed: 1.5 },
          saver: { running: false, intervalSec: 60, items },
        };
        fs.writeFileSync(path.join(legacyDir, 'state.json'), JSON.stringify(fullState));
        const capFrom = legacyHost.log.length;
        legacyChild = spawnPlugin({ pluginDir, dataDir: legacyDir, tmpRoot, host: legacyHost, saverMs: SAVER_TEST_MS, idleMs: 3600000 });
        try {
          await legacyHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin cap', capFrom, 8000);
          await legacyHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings cap', capFrom, 3000);
          legacyHost.sendGlobalSettings(fullState);
          const capPiFrom = legacyHost.log.length;
          legacyHost.openPi('pi-cap');
          legacyHost.sendToPlugin({ type: 'getStatus' });
          const status = await legacyHost.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver && s.screensaver.items.length === 200 && s.gif && s.gif.name === 'Legacy Clip.gif',
            'full playlist status', capPiFrom, 10000
          );
          eq(status.screensaver.maxItems, 200, 'cap reported as 200');
          eq(status.screensaver.items[199].name, 'Cap 199.png', 'last playlist item present');
          eq(status.screensaver.running, false, 'full playlist not running');
          eq(status.screensaver.autoStart, true, 'version 2 state gets auto-start on');
          eq(status.screensaver.idleMinutes, 2, 'version 2 state gets a 2 minute idle time');
          eq(status.screensaver.screenOffMinutes, 15, 'version 2 state gets a 15 minute screen-off time');
          eq(status.screensaver.fadeMs, 500, 'version 2 state gets a 0.5 second fade time');
          eq(status.screensaver.wakeFadeMs, 0, 'version 2 state gets wake fade off');
          const capDisk = JSON.parse(fs.readFileSync(path.join(legacyDir, 'state.json'), 'utf8'));
          eq(capDisk.version, 7, 'version 2 state.json upgraded to version 7');
          eq(capDisk.saver.autoStart, true, 'version 2 disk state gets auto-start on');
          eq(capDisk.saver.idleMinutes, 2, 'version 2 disk state gets a 2 minute idle time');
          eq(capDisk.saver.screenOffMinutes, 15, 'version 2 disk state gets a 15 minute screen-off time');
          eq(capDisk.saver.fadeMs, 500, 'version 2 disk state gets a 0.5 second fade time');
          eq(capDisk.saver.wakeFadeMs, 0, 'version 2 disk state gets wake fade off');
          eq(fs.readdirSync(mediaDir).length, 200, 'all 200 playlist files kept');
          const errFrom = legacyHost.log.length;
          legacyHost.sendToPlugin({ type: 'uploadStart', uploadId: 'cap-over', name: 'One Too Many.png', size: pngFixture.length, target: 'playlist' });
          const err = await legacyHost.waitFor(
            (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
            'playlist full error', errFrom, 3000
          );
          check(/playlist is full \(200 items\)/i.test(err.payload.message), 'playlist cap error message');
          // A main GIF upload is still accepted while the playlist is full.
          const mainFrom = legacyHost.log.length;
          legacyHost.sendToPlugin({ type: 'uploadStart', uploadId: 'cap-main', name: 'Still Allowed.gif', size: uploadGif.length });
          const ready = await legacyHost.waitFor(
            (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'uploadReady' && m.payload.uploadId === 'cap-main',
            'main upload allowed at cap', mainFrom, 3000
          );
          eq(ready.payload.target, 'main', 'main upload target');
          checkPiRouting(legacyHost, 'pi-cap', capPiFrom, 'cap panel');
          legacyHost.closePi('pi-cap');
          eq(legacyHost.protocolError, null, 'no protocol errors in the migration host');
        } finally {
          await stopChild(legacyChild);
        }
      } finally {
        await legacyHost.stop();
      }
    });

    await step('Partial deck: Full Deck GIF keys show the plugin icon until all 15 keys are filled', async () => {
      const dropDir = path.join(tmpRoot, 'dropData');
      fs.mkdirSync(path.join(dropDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(dropDir, 'gifs'), { recursive: true });
      const dropHost = new MockHost();
      await dropHost.start();
      let dropChild = null;
      try {
        const startFrom = dropHost.log.length;
        dropChild = spawnPlugin({ pluginDir, dataDir: dropDir, tmpRoot, host: dropHost, saverMs: 5000, idleMs: 3600000 });
        await dropHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin drop host', startFrom, 8000);
        await dropHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings drop host', startFrom, 3000);
        dropHost.sendGlobalSettings({});
        const piFrom = dropHost.log.length;
        dropHost.openPi('pi-drop-1');
        dropHost.sendToPlugin({ type: 'getStatus' });
        await dropHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'drop host ready', piFrom, 30000);
        const ctx = (col, row) => `dropdeck-key-${col}-${row}`;

        // One to fourteen keys: each shows the plugin icon, not a GIF slice.
        let from = dropHost.log.length;
        for (let row = 0; row < 3; row++) {
          for (let col = 0; col < 5; col++) {
            sendUserKeyAppear(dropHost, ctx(col, row), col, row);
            const used = row * 5 + col + 1;
            await dropHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === used, `partial coverage ${used}`, from, 5000);
          }
        }
        // The 15th key completes the deck: all keys switch from icons to GIF tiles.
        const fullBatch = await waitUntil(() => findFullFrameBatch(dropHost, from, 'dropdeck'), 8000, 'full deck tiles after the 15th key');
        check(fullBatch.every((m) => m.payload.image !== PLUGIN_ICON_URL), 'a full 15-key deck shows GIF tiles');
        for (let row = 0; row < 3; row++) {
          for (let col = 0; col < 5; col++) {
            const sent = dropHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === ctx(col, row));
            if (col === 4 && row === 2) {
              check(sent.length >= 1 && sent.every((m) => m.payload.image !== PLUGIN_ICON_URL),
                'the 15th key goes straight to the GIF tile');
            } else {
              check(sent.length >= 2 && sent[0].payload.image === PLUGIN_ICON_URL,
                `key ${col},${row} showed the plugin icon while the deck was partial`);
              check(sent[sent.length - 1].payload.image !== PLUGIN_ICON_URL,
                `key ${col},${row} shows the GIF after all 15 keys are filled`);
            }
          }
        }

        // Remove the last key: the remaining 14 keys go back to the plugin icon.
        const removeFrom = dropHost.log.length;
        dropHost.send({ event: 'willDisappear', action: TILE_UUID, context: ctx(4, 2), device: 'CN001V3Device', payload: {} });
        await dropHost.waitForStatus((s) => s.coverage.used === 14, 'coverage drops to 14 keys', removeFrom, 5000);
        await waitUntil(() => {
          const shown = dropHost.log.slice(removeFrom).filter((m) => m.event === 'setImage' &&
            typeof m.context === 'string' && m.context.startsWith('dropdeck-key-') && m.payload.image === PLUGIN_ICON_URL);
          return new Set(shown.map((m) => m.context)).size === 14;
        }, 5000, '14 remaining keys show the plugin icon');
        const afterDrop = dropHost.log.slice(removeFrom).filter((m) => m.event === 'setImage' &&
          typeof m.context === 'string' && m.context.startsWith('dropdeck-key-'));
        check(afterDrop.length >= 14 && afterDrop.every((m) => m.payload.image === PLUGIN_ICON_URL),
          'a partial deck shows only the plugin icon on its remaining GIF Deck keys');
        eq(dropHost.log.slice(removeFrom).filter((m) => m.event === 'setImage' && m.context === ctx(4, 2)).length, 0,
          'the removed key gets no image');

        // Add the key again: the full deck returns to GIF tiles.
        const addFrom = dropHost.log.length;
        sendUserKeyAppear(dropHost, ctx(4, 2), 4, 2);
        await dropHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 15, 'coverage returns to 15 keys', addFrom, 5000);
        const againBatch = await waitUntil(() => findFullFrameBatch(dropHost, addFrom, 'dropdeck'), 8000, 'full deck tiles after the key returns');
        check(againBatch.every((m) => m.payload.image !== PLUGIN_ICON_URL), 'the full deck shows GIF tiles again');
        eq(dropHost.piRoutingErrors.length, 0, 'no PI routing errors in the partial-deck host');
        eq(dropHost.protocolError, null, 'no protocol errors in the partial-deck host');
        dropHost.closePi('pi-drop-1');
      } finally {
        await stopChild(dropChild);
        await dropHost.stop();
      }
    });

    await step('One key: the screensaver profile takes over all 15 keys, and double-click restores the user profile', async () => {
      const bgDir = path.join(tmpRoot, 'bgData');
      fs.mkdirSync(path.join(bgDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(bgDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(bgDir, 'media', `${gifItemId}.gif`), uploadGif);
      fs.writeFileSync(path.join(bgDir, 'media', `${pngItemId}.png`), pngFixture);
      const bgState = {
        version: 3, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: true, idleMinutes: 2,
          items: [
            { id: gifItemId, name: 'Loop Animation.gif', kind: 'gif', format: 'gif', size: uploadGif.length, width: 200, height: 112, frames: 12, durationMs: 1200 },
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
          ],
        },
      };
      fs.writeFileSync(path.join(bgDir, 'state.json'), JSON.stringify(bgState));
      const bgHost = new MockHost();
      await bgHost.start();
      let bgChild = null;
      try {
        const startFrom = bgHost.log.length;
        bgChild = spawnPlugin({ pluginDir, dataDir: bgDir, tmpRoot, host: bgHost, saverMs: 5000, idleMs: 3600000 });
        await bgHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin single-key host', startFrom, 8000);
        await bgHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings single-key host', startFrom, 3000);
        bgHost.sendGlobalSettings(bgState);
        const piFrom = bgHost.log.length;
        bgHost.openPi('pi-bg-1');
        bgHost.sendToPlugin({ type: 'getStatus' });
        await bgHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'single-key host ready', piFrom, 30000);

        // Only one key runs Full Deck GIF.
        const keyCtx = 'bg-key-2-1';
        const appearFrom = bgHost.log.length;
        sendUserKeyAppear(bgHost, keyCtx, 2, 1);
        let status = await bgHost.waitForStatus(
          (s) => s.phase === 'ready' && s.coverage.used === 1 && s.screensaver.idleArmed === true,
          'single key coverage', appearFrom, 10000
        );
        eq(status.coverage.used, 1, 'only one GIF Deck key is in the user profile');
        eq(status.screensaver.profileTakeover, 'off', 'no profile takeover before the screensaver starts');
        eq(status.screensaver.fullDeckProfile, false, 'full-deck profile flag is off before start');
        await waitUntil(
          () => bgHost.log.slice(appearFrom).some((m) => isIconImage(m) && m.context === keyCtx),
          5000, 'the single trigger key shows the plugin icon'
        );
        const introImages = bgHost.log.slice(appearFrom).filter((m) => m.event === 'setImage' && m.context === keyCtx);
        check(introImages.length >= 1 && introImages.every((m) => m.payload.image === PLUGIN_ICON_URL),
          'the single trigger key shows only the plugin icon before the screensaver starts');
        const introIcon = decodeDataUrlPng(PLUGIN_ICON_URL);
        check(introIcon.width === 144 && introIcon.height === 144, 'the trigger key icon is the 144x144 plugin key icon');

        // The user is on page 2 of their own scene (page index 1).
        bgHost.userPage = 1;

        // Start from the panel button: the plugin asks for the bundled 15-key profile.
        let from = bgHost.log.length;
        bgHost.sendToPlugin({ type: 'startScreensaver' });
        const switchMsg = await bgHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver',
          'switch to the GIF Deck Screensaver profile', from, 5000
        );
        eq(switchMsg.context, PLUGIN_UUID, 'profile switch uses the plugin registration context');
        eq(switchMsg.device, 'CN001V3Device', 'profile switch targets the deck device');
        check(switchMsg.payload.page === undefined, 'profile switch uses the default page');
        status = await bgHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 0 &&
            s.coverage.used === 15 && s.screensaver.profileTakeover === 'active' && s.screensaver.fullDeckProfile === true,
          'full-deck profile takeover ready', from, 30000
        );
        eq(status.screensaver.pressCount, 0, 'panel start needs a double-click to stop');
        eq(bgHost.savedState && bgHost.savedState.profile, 'user-scene', 'mock host records the current scene before the switch');
        eq(bgHost.savedState && bgHost.savedState.page, 1, 'mock host records the current page before the switch');
        eq(status.screensaver.idleArmed, false, 'idle timer stops during the screensaver');
        eq(status.screensaver.fullDeckProfile, true, 'full-deck profile is active');
        const userImagesDuringStart = bgHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx);
        check(userImagesDuringStart.length >= 1 && userImagesDuringStart.every((m) => m.payload.image === PLUGIN_ICON_URL),
          'the trigger key keeps the plugin icon while the screensaver loads and switches');
        check(
          bgHost.sentLog.some((m) => m.event === 'willDisappear' && m.context === keyCtx),
          'the user key leaves the deck while the screensaver profile is shown'
        );
        const takenKeys = bgHost.sentLog.filter((m) => m.event === 'willAppear' && typeof m.context === 'string' && m.context.startsWith('saverdeck-key-'));
        eq(takenKeys.length, 15, 'the screensaver profile shows all 15 GIF Deck keys');
        const regs = bgHost.log.slice(from).filter((m) => m.event === 'registrationScreenSaverEvent');
        check(regs.length >= 1, 'screensaver events are registered');
        check(regs[regs.length - 1].context !== PLUGIN_UUID && isKeyContext(regs[regs.length - 1].context),
          'screensaver registration uses the active action instance context');
        check(
          bgHost.sentLog.some((m) => m.event === 'unRegistrationScreenSaverEvent' && m.context === keyCtx),
          'mock host sends an unregistration notice for the plugin previous key context'
        );
        eq(status.screensaver.autoStartBlocked, false, 'a notice for the plugin old key does not block auto-start');
        eq(bgHost.saverRegistrations.get('CN001V3Device').context, regs[regs.length - 1].context,
          'mock host keeps the screensaver key registration');
        const firstBatch = await waitUntil(() => findFullFrameBatch(bgHost, from, 'saverdeck'), 8000, 'full-deck screensaver tiles');
        check(firstBatch.every((m) => decodeDataUrlPng(m.payload.image).width === 144), 'screensaver tiles are 144x144');
        check(firstBatch.every((m) => m.payload.image !== PLUGIN_ICON_URL), 'screensaver profile keys show the user image, not the plugin icon');
        eq(new Set(firstBatch.map((m) => m.payload.image)).size, 15, 'screensaver paints 15 distinct tiles');
        await waitUntil(
          () => new Set(bgHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context.startsWith('saverdeck-')).map((m) => m.payload.image)).size >= 2,
          5000, 'animated screensaver tiles on the profile'
        );
        eq(bgHost.log.slice(from).filter((m) => m.event === 'setBackground' || m.event === 'stopBackground').length, 0,
          'no background-layer messages are used');

        // Double-click on the screensaver keys: first click counted, second stops and restores the profile.
        let pressFrom = bgHost.log.length;
        bgHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-3-2', payload: {} });
        status = await bgHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.pressCount === 1,
          'first click of the double-click', pressFrom, 3000
        );
        eq(status.screensaver.running, true, 'first click keeps the screensaver running');
        eq(status.screensaver.fullDeckProfile, true, 'profile stays active after the first click');
        await sleep(150);
        pressFrom = bgHost.log.length;
        bgHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-1-0', payload: {} });
        const restoreMsg = await bgHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '',
          'restore the user profile', pressFrom, 3000
        );
        eq(restoreMsg.context, PLUGIN_UUID, 'restore uses the plugin registration context');
        eq(restoreMsg.device, 'CN001V3Device', 'restore targets the deck device');
        check(restoreMsg.payload.page === undefined, 'restore leaves the scene and page to the host-saved state');
        status = await bgHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true &&
            s.coverage.used === 1 && s.screensaver.profileTakeover === 'off',
          'main GIF on the user profile after double-click', pressFrom, 30000
        );
        eq(status.screensaver.running, false, 'double-click clears running');
        eq(status.screensaver.pressCount, 0, 'press count clears after stop');
        eq(bgHost.restoredState && bgHost.restoredState.profile, 'user-scene', 'mock host restores the recorded scene after the double-click');
        eq(bgHost.restoredState && bgHost.restoredState.page, 1, 'mock host restores the recorded page after the double-click');
        eq(status.screensaver.fullDeckProfile, false, 'full-deck profile flag clears after stop');
        check(bgHost.sentLog.some((m) => m.event === 'willDisappear' && m.context === 'saverdeck-key-0-0'), 'the screensaver keys leave the deck');
        eq(bgHost.sentLog.filter((m) => m.event === 'willAppear' && m.context === keyCtx).length, 2, 'the user key returns after the restore');
        await waitUntil(
          () => bgHost.log.slice(pressFrom).some((m) => m.event === 'setImage' && m.context === keyCtx),
          6000, 'main GIF repaints the user key after restore'
        );
        const restoredTile = bgHost.log.slice(pressFrom).filter((m) => m.event === 'setImage' && m.context === keyCtx).pop();
        check(restoredTile.payload.image === PLUGIN_ICON_URL, 'restored user key shows the plugin icon, not a GIF slice');
        const restoredIcon = decodeDataUrlPng(restoredTile.payload.image);
        check(restoredIcon.width === 144 && restoredIcon.height === 144, 'restored user key shows the 144x144 plugin key icon');
        eq(JSON.parse(fs.readFileSync(path.join(bgDir, 'state.json'), 'utf8')).saver.running, false, 'stop saves running=false');
        check(status.screensaver.idleArmed === true && status.screensaver.idleRemainingMs > 0, 'idle timer arms again after stop');

        // Start from the deck key: the start click is not a stop click.
        bgHost.userPage = 2;
        from = bgHost.log.length;
        bgHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await sleep(25);
        // The same physical press can also send keyUpCord and stopBackground.
        // They must merge into the start press and must not count as a stop press.
        bgHost.send({ event: 'keyUpCord', device: 'CN001V3Device', payload: { coordinates: { x: 2, y: 1 }, size: { width: 144, height: 144 } }, isInMultiAction: false });
        await sleep(15);
        bgHost.send({ event: 'stopBackground', device: 'CN001V3Device', payload: {} });
        const deckSwitch = await bgHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver',
          'deck-click switch to the screensaver profile', from, 5000
        );
        check(deckSwitch.payload.page === undefined, 'deck-click switch leaves the page unset so the host keeps the saved page');
        status = await bgHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.coverage.used === 15 &&
            s.screensaver.profileTakeover === 'active',
          'deck-click started screensaver on the full deck', from, 30000
        );
        eq(status.screensaver.pressCount, 0, 'deck start click and its trailing signals do not count as stop clicks');
        eq(bgHost.savedState && bgHost.savedState.page, 2, 'mock host records the current page on a deck start');
        // One click after the start keeps the screensaver on.
        let deckPressFrom = bgHost.log.length;
        bgHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-4-0', payload: {} });
        status = await bgHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.pressCount === 1,
          'first click after a deck start is counted', deckPressFrom, 3000
        );
        eq(status.screensaver.active, true, 'one click after a deck start keeps the screensaver on');
        await sleep(150);
        from = bgHost.log.length;
        bgHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-4-1', payload: {} });
        status = await bgHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true &&
            s.coverage.used === 1 && s.screensaver.pressCount === 0,
          'double-click after a deck start stops the screensaver', from, 30000
        );
        check(bgHost.log.slice(from).some((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '' && m.payload.page === undefined), 'deck-start stop sends a plain restore for the saved scene and page');
        eq(bgHost.restoredState && bgHost.restoredState.page, 2, 'mock host restores the recorded page after a deck start');
        await waitUntil(() => bgHost.log.slice(from).some((m) => m.event === 'setImage' && m.context === keyCtx), 6000, 'trigger key repaints after deck-start stop');
        const afterDeckStop = bgHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx).pop();
        check(afterDeckStop.payload.image === PLUGIN_ICON_URL, 'the user key returns to the plugin icon after a deck-start stop');
        eq(bgHost.sentLog.filter((m) => m.event === 'willAppear' && m.context === keyCtx).length, 3, 'the user key returns after the deck-start stop');
        eq(bgHost.log.slice(startFrom).filter((m) => m.event === 'setImage' && typeof m.context === 'string' &&
          m.context.startsWith('saverdeck-key-') && m.payload.image === PLUGIN_ICON_URL).length, 0,
          'no screensaver profile key ever shows the plugin icon');
        eq(bgHost.log.slice(startFrom).filter((m) => m.event === 'setBackground' || m.event === 'stopBackground').length, 0, 'no background-layer messages in the whole one-key run');
        eq(bgHost.piRoutingErrors.length, 0, 'no PI routing errors in the single-key host');
        eq(bgHost.protocolError, null, 'no protocol errors in the single-key host');
        bgHost.closePi('pi-bg-1');
      } finally {
        await stopChild(bgChild);
        await bgHost.stop();
      }
    });

    await step('One key without the bundled profile: double-click stops the saver, and idle starts it again', async () => {
      const npDir = path.join(tmpRoot, 'noProfileData');
      fs.mkdirSync(path.join(npDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(npDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(npDir, 'media', `${pngItemId}.png`), pngFixture);
      const npState = {
        version: 3, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: true, idleMinutes: 2,
          items: [
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
          ],
        },
      };
      fs.writeFileSync(path.join(npDir, 'state.json'), JSON.stringify(npState));
      const npHost = new MockHost();
      npHost.profileInstalled = false;
      await npHost.start();
      let npChild = null;
      try {
        const startFrom = npHost.log.length;
        npChild = spawnPlugin({ pluginDir, dataDir: npDir, tmpRoot, host: npHost, saverMs: 5000, idleMs: 3000, takeoverMs: 250 });
        await npHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin fallback host', startFrom, 8000);
        await npHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings fallback host', startFrom, 3000);
        npHost.sendGlobalSettings(npState);
        const piFrom = npHost.log.length;
        npHost.openPi('pi-noprof-1');
        npHost.sendToPlugin({ type: 'getStatus' });
        await npHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'fallback host ready', piFrom, 30000);

        const keyCtx = 'noprof-key-2-1';
        let from = npHost.log.length;
        sendUserKeyAppear(npHost, keyCtx, 2, 1);
        await npHost.waitForStatus(
          (s) => s.phase === 'ready' && s.coverage.used === 1 && s.screensaver.idleArmed === true,
          'single key ready without profile', from, 10000
        );
        await waitUntil(
          () => npHost.log.slice(from).some((m) => isIconImage(m) && m.context === keyCtx),
          5000, 'fallback trigger key shows the plugin icon'
        );
        const npIntro = npHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx);
        check(npIntro.length >= 1 && npIntro.every((m) => m.payload.image === PLUGIN_ICON_URL),
          'the fallback trigger key shows only the plugin icon before the screensaver starts');

        // Start from the panel: the host does not switch profiles, so the saver falls back to the user key.
        from = npHost.log.length;
        npHost.sendToPlugin({ type: 'startScreensaver' });
        await npHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver',
          'profile switch request without the profile', from, 5000
        );
        let status = await npHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'unavailable',
          'missing profile falls back to the user key', from, 10000
        );
        eq(status.coverage.used, 1, 'the user key keeps the deck');
        eq(status.screensaver.fullDeckProfile, false, 'no full-deck profile is active');
        const fallbackTile = await waitUntil(() => npHost.log.slice(from).find(
          (m) => m.event === 'setImage' && m.context === keyCtx && m.payload.image !== PLUGIN_ICON_URL), 5000, 'fallback screensaver paints its image on the user key');
        eq(decodeDataUrlPng(fallbackTile.payload.image).width, 144, 'fallback screensaver key shows a 144x144 user tile, not the plugin icon');

        // One click alone does not stop it; the press counter resets after the double-click window.
        let pressFrom = npHost.log.length;
        npHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await npHost.waitForStatus((s) => s.screensaver.active === true && s.screensaver.pressCount === 1, 'first click counted in fallback', pressFrom, 3000);
        await sleep(800);
        let checkFrom = npHost.log.length;
        npHost.sendToPlugin({ type: 'getStatus' });
        status = await npHost.waitForStatus(() => true, 'status after click window', checkFrom, 3000);
        eq(status.screensaver.active, true, 'one click after the window does not stop the screensaver');
        eq(status.screensaver.pressCount, 0, 'press counter resets after the double-click window');
        eq(npHost.log.filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '').length, 0, 'no profile restore is sent when no profile was switched');

        // Double-click stops the screensaver.
        from = npHost.log.length;
        npHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await npHost.waitForStatus((s) => s.screensaver.pressCount === 1, 'double-click first click in fallback', from, 3000);
        await sleep(150);
        from = npHost.log.length;
        npHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        status = await npHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true &&
            s.coverage.used === 1 && s.screensaver.idleArmed === true && s.screensaver.idleRemainingMs > 0,
          'double-click stops the fallback screensaver', from, 10000
        );
        eq(status.screensaver.pressCount, 0, 'press count clears after fallback stop');
        eq(status.screensaver.running, false, 'fallback stop clears running');
        eq(JSON.parse(fs.readFileSync(path.join(npDir, 'state.json'), 'utf8')).saver.running, false, 'fallback stop saves running=false');
        await waitUntil(() => npHost.log.slice(from).some((m) => m.event === 'setImage' && m.context === keyCtx), 5000, 'trigger key repaints after fallback stop');
        const npRestored = npHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx).pop();
        check(npRestored.payload.image === PLUGIN_ICON_URL, 'the fallback trigger key returns to the plugin icon after stop');

        // The screensaver returns by itself after the configured idle time.
        const idleFrom = npHost.log.length;
        status = await npHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'unavailable' && s.screensaver.pressCount === 0,
          'screensaver returns after idle time', idleFrom, 9000
        );
        check(npHost.log.slice(idleFrom).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver').length >= 1, 'idle start asks for the profile again');
        eq(status.coverage.used, 1, 'idle screensaver shows on the user key without the profile');
        await waitUntil(() => npHost.log.slice(idleFrom).some(
          (m) => m.event === 'setImage' && m.context === keyCtx && m.payload.image !== PLUGIN_ICON_URL), 5000, 'idle fallback saver paints a user image on the trigger key');

        // Panel Stop ends it and re-arms the idle timer.
        from = npHost.log.length;
        npHost.sendToPlugin({ type: 'stopScreensaver' });
        status = await npHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true && s.screensaver.idleArmed === true,
          'panel stop after fallback', from, 10000
        );
        eq(npHost.log.slice(startFrom).filter((m) => m.event === 'setBackground' || m.event === 'stopBackground').length, 0, 'no background-layer messages in the fallback run');
        eq(npHost.log.slice(startFrom).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '').length, 0, 'fallback never restores a profile that was not switched');

        // A takeover notice without a key context cannot belong to a newer
        // plugin registration, so it blocks auto-start even while the saver is off.
        from = npHost.log.length;
        npHost.send({ event: 'unRegistrationScreenSaverEvent', action: TILE_UUID, device: 'CN001V3Device' });
        status = await npHost.waitForStatus(
          (s) => s.screensaver.active === false && s.screensaver.autoStartBlocked === true && s.screensaver.idleArmed === false,
          'unregistration without context blocks auto-start', from, 3000
        );
        eq(status.screensaver.autoStartBlocked, true, 'notice without context blocks auto-start while idle is armed');
        eq(status.screensaver.idleArmed, false, 'idle timer is disarmed after takeover while inactive');
        eq(npHost.piRoutingErrors.length, 0, 'no PI routing errors in the fallback host');
        eq(npHost.protocolError, null, 'no protocol errors in the fallback host');
        npHost.closePi('pi-noprof-1');
      } finally {
        await stopChild(npChild);
        await npHost.stop();
      }
    });

    await step('Idle auto-start: key activity resets the timer, double-click stops, unregistration blocks idle start', async () => {
      const idleDir = path.join(tmpRoot, 'idleData');
      fs.mkdirSync(path.join(idleDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(idleDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(idleDir, 'media', `${pngItemId}.png`), pngFixture);
      const idleState = {
        version: 3, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: true, idleMinutes: 2,
          items: [{ id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 }],
        },
      };
      fs.writeFileSync(path.join(idleDir, 'state.json'), JSON.stringify(idleState));
      const idleHost = new MockHost();
      idleHost.userPage = 3;
      // The app keeps the last screensaver registration while it runs. After a
      // plugin restart that context comes from the earlier plugin process.
      idleHost.saverRegistrations.set('CN001V3Device', { context: 'old-plugin-run-key' });
      await idleHost.start();
      let idleChild = null;
      try {
        const startFrom = idleHost.log.length;
        idleChild = spawnPlugin({ pluginDir, dataDir: idleDir, tmpRoot, host: idleHost, saverMs: 5000, idleMs: 3000 });
        await idleHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin idle host', startFrom, 8000);
        await idleHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings idle host', startFrom, 3000);
        idleHost.sendGlobalSettings(idleState);
        const piFrom = idleHost.log.length;
        idleHost.openPi('pi-idle-1');
        idleHost.sendToPlugin({ type: 'getStatus' });
        await idleHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'idle host ready', piFrom, 30000);
        const keyCtx = 'idle-key-1-1';
        let from = idleHost.log.length;
        sendUserKeyAppear(idleHost, keyCtx, 1, 1);
        let status = await idleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.coverage.used === 1 && s.screensaver.idleArmed === true,
          'idle timer armed', from, 10000
        );
        eq(status.screensaver.autoStart, true, 'auto-start is on');
        eq(status.screensaver.autoStartBlocked, false, 'auto-start is not blocked at first');
        eq(status.screensaver.idleMinutes, 2, 'saved idle minutes shown');
        check(status.screensaver.idleRemainingMs > 0, 'idle countdown is running');

        // A press on any deck key (outside the saver) resets the idle countdown.
        await sleep(500);
        idleHost.send({
          event: 'keyUpCord', device: 'CN001V3Device',
          payload: { coordinates: { x: 0, y: 0 }, size: { width: 144, height: 144 } },
          isInMultiAction: false,
        });
        await sleep(850); // ~1.35 s after key appear, but only ~0.85 s after the press.
        let checkFrom = idleHost.log.length;
        idleHost.sendToPlugin({ type: 'getStatus' });
        status = await idleHost.waitForStatus(() => true, 'status before idle start', checkFrom, 3000);
        eq(status.screensaver.active, false, 'key activity resets the idle timer');
        eq(status.screensaver.idleArmed, true, 'idle timer stays armed after a key press');

        // With no more activity, the screensaver starts by itself and covers all 15 keys.
        from = idleHost.log.length;
        status = await idleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.coverage.used === 15 &&
            s.screensaver.profileTakeover === 'active' && s.screensaver.fullDeckProfile === true && s.screensaver.index === 0,
          'idle screensaver auto-start with full-deck profile', from, 6000
        );
        eq(status.screensaver.pressCount, 0, 'auto-start does not count as a click');
        eq(status.screensaver.idleArmed, false, 'idle timer stops after auto-start');
        eq(status.screensaver.idleRemainingMs, 0, 'idle countdown stops after auto-start');
        eq(status.screensaver.autoStartBlocked, false, 'auto-start is not blocked by stale registrations');
        check(
          idleHost.sentLog.some((m) => m.event === 'unRegistrationScreenSaverEvent' && m.context === 'old-plugin-run-key'),
          'stale host registration from an earlier plugin run is replaced without blocking'
        );
        eq(idleHost.savedState && idleHost.savedState.page, 3, 'mock host records the current page on auto-start');
        check(idleHost.log.slice(from).some((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver'), 'auto-start switches to the full-deck screensaver profile');
        const idleRegs = idleHost.log.slice(from).filter((m) => m.event === 'registrationScreenSaverEvent');
        check(idleRegs.length >= 1, 'auto-start registers the screensaver');
        check(idleRegs[idleRegs.length - 1].context.startsWith('saverdeck-key-'), 'auto-start registration uses the active profile key context');
        await waitUntil(() => findFullFrameBatch(idleHost, from, 'saverdeck'), 8000, 'auto-started full-deck tiles');
        eq(idleHost.log.slice(from).filter((m) => m.event === 'setBackground' || m.event === 'stopBackground').length, 0, 'auto-start uses no background-layer messages');

        // Double-click stops it and restores the user profile.
        let pressFrom = idleHost.log.length;
        idleHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-3-2', payload: {} });
        status = await idleHost.waitForStatus((s) => s.screensaver.active === true && s.screensaver.pressCount === 1, 'auto-started saver first click', pressFrom, 3000);
        eq(status.screensaver.running, true, 'first click after auto-start keeps the screensaver on');
        await sleep(150);
        pressFrom = idleHost.log.length;
        idleHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-0-1', payload: {} });
        const restore1 = await idleHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '',
          'auto-started saver restores the user profile', pressFrom, 3000
        );
        eq(restore1.device, 'CN001V3Device', 'double-click restore targets the deck device');
        check(restore1.payload.page === undefined, 'auto-start restore leaves the scene and page to the host-saved state');
        status = await idleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true &&
            s.coverage.used === 1 && s.screensaver.pressCount === 0 && s.screensaver.idleArmed === true && s.screensaver.idleRemainingMs > 0,
          'auto-started saver stops by double-click and restores the user key', pressFrom, 30000
        );
        eq(idleHost.restoredState && idleHost.restoredState.page, 3, 'mock host restores the recorded page after auto-start');
        eq(status.screensaver.running, false, 'double-click clears running after auto-start');
        eq(idleHost.sentLog.filter((m) => m.event === 'willAppear' && m.context === keyCtx).length, 2, 'double-click brings the user key back');
        check(idleHost.sentLog.some((m) => m.event === 'willDisappear' && m.context === 'saverdeck-key-0-0'), 'double-click removes the screensaver keys');

        // It starts again by itself after the idle time.
        from = idleHost.log.length;
        status = await idleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.coverage.used === 15 &&
            s.screensaver.profileTakeover === 'active' && s.screensaver.pressCount === 0,
          'second idle auto-start', from, 8000
        );
        eq(status.screensaver.idleArmed, false, 'idle timer stops again after the second auto-start');

        // The second auto-start replaced the first run's registration; its
        // notice for the old key context must not block auto-start.
        eq(status.screensaver.autoStartBlocked, false, 'second auto-start is not blocked by the previous registration');
        check(idleHost.saverRegistrations.get('CN001V3Device').context.startsWith('saverdeck-key-'),
          'mock host keeps the latest screensaver key registration');

        // Another plugin takes screensaver control: stop now, restore the user profile and stay off.
        // The host reports the context registered now to the plugin that owned it.
        from = idleHost.log.length;
        idleHost.send({
          event: 'unRegistrationScreenSaverEvent', action: TILE_UUID,
          context: idleHost.saverRegistrations.get('CN001V3Device').context, device: 'CN001V3Device',
        });
        const restore2 = await idleHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '',
          'unregistration restores the user profile', from, 3000
        );
        eq(restore2.device, 'CN001V3Device', 'unregistration restore targets the deck device');
        status = await idleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true &&
            s.coverage.used === 1 && s.screensaver.autoStartBlocked === true,
          'unregistration stops the screensaver', from, 30000
        );
        eq(status.screensaver.idleArmed, false, 'idle auto-start is off after unregistration');
        eq(status.screensaver.idleRemainingMs, 0, 'idle countdown is cleared after unregistration');
        eq(status.screensaver.autoStartBlocked, true, 'unregistration marks auto-start as blocked');
        eq(idleHost.sentLog.filter((m) => m.event === 'willAppear' && m.context === keyCtx).length, 3, 'unregistration brings the user key back');
        await sleep(3600); // longer than the test idle time (3 s)
        checkFrom = idleHost.log.length;
        idleHost.sendToPlugin({ type: 'getStatus' });
        status = await idleHost.waitForStatus(() => true, 'status after unregistration', checkFrom, 3000);
        eq(status.screensaver.active, false, 'screensaver does not auto-start after unregistration');
        eq(idleHost.log.slice(from).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver').length, 0, 'no takeover request after unregistration');
        eq(idleHost.log.slice(from).filter((m) => m.event === 'setBackground' || m.event === 'stopBackground').length, 0, 'no background-layer messages after unregistration');

        // The panel button still starts the screensaver while auto-start is blocked.
        from = idleHost.log.length;
        idleHost.sendToPlugin({ type: 'startScreensaver' });
        await idleHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver',
          'manual start after unregistration switches profile', from, 3000
        );
        status = await idleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.coverage.used === 15 && s.screensaver.profileTakeover === 'active',
          'manual start after unregistration', from, 30000
        );
        eq(status.screensaver.pressCount, 0, 'manual start after unregistration needs a double-click');
        eq(status.screensaver.autoStartBlocked, true, 'manual start keeps auto-start blocked');
        const beforeStop = idleHost.log.length;
        idleHost.sendToPlugin({ type: 'stopScreensaver' });
        await idleHost.waitFor(
          (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '',
          'manual stop restores the user profile', beforeStop, 3000
        );
        status = await idleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true && s.coverage.used === 1,
          'manual stop after unregistration', beforeStop, 30000
        );
        eq(status.screensaver.idleArmed, false, 'auto-start stays off after manual stop');
        eq(status.screensaver.autoStartBlocked, true, 'auto-start stays blocked after manual stop');
        eq(idleHost.log.slice(startFrom).filter((m) => m.event === 'setBackground' || m.event === 'stopBackground').length, 0, 'no background-layer messages in the idle host');
        eq(idleHost.piRoutingErrors.length, 0, 'no PI routing errors in the idle host');
        eq(idleHost.protocolError, null, 'no protocol errors in the idle host');
        idleHost.closePi('pi-idle-1');
      } finally {
        await stopChild(idleChild);
        await idleHost.stop();
      }
    });

    await step('Fade out and fade in between different GIFs, and fade options validate', async () => {
      const fadeDir = path.join(tmpRoot, 'fadeData');
      fs.mkdirSync(path.join(fadeDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(fadeDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(fadeDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(fadeDir, 'media', `${gifItemId}.gif`), uploadGif);
      fs.writeFileSync(path.join(fadeDir, 'media', `${jpgItemId}.jpg`), jpgFixture);
      const fadeState = {
        version: 5, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: false, idleMinutes: 2, screenOffMinutes: 15, fadeMs: 500,
          items: [
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
            { id: gifItemId, name: 'Loop Animation.gif', kind: 'gif', format: 'gif', size: uploadGif.length, width: 200, height: 112, frames: 12, durationMs: 1200 },
            { id: jpgItemId, name: 'Warm Photo.jpg', kind: 'image', format: 'jpeg', size: jpgFixture.length, width: 80, height: 60, frames: 1, durationMs: 0 },
          ],
        },
      };
      fs.writeFileSync(path.join(fadeDir, 'state.json'), JSON.stringify(fadeState));
      const fadeHost = new MockHost();
      await fadeHost.start();
      let fadeChild = null;
      try {
        const startFrom = fadeHost.log.length;
        fadeChild = spawnPlugin({ pluginDir, dataDir: fadeDir, tmpRoot, host: fadeHost, saverMs: 8000, idleMs: 3600000 });
        await fadeHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin fade host', startFrom, 8000);
        await fadeHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings fade host', startFrom, 3000);
        fadeHost.sendGlobalSettings(fadeState);
        const piFrom = fadeHost.log.length;
        fadeHost.openPi('pi-fade-1');
        fadeHost.sendToPlugin({ type: 'getStatus' });
        await fadeHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'fade host ready', piFrom, 30000);
        const infoFade = new Set();
        let from = fadeHost.log.length;
        appearRun(fadeHost, 'fadedeck', infoFade);
        let status = await fadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.coverage.used === 15,
          'fade host 15 keys ready', from, 15000
        );
        eq(status.screensaver.fadeMs, 500, 'saved fade time is 0.5 seconds');
        eq(status.screensaver.fadeChoices.join(','), '0,250,500,1000,2000', 'fade choices are reported');
        eq(status.screensaver.wakeFadeMs, 0, 'version 5 state gets wake fade off');
        const fadeDisk0 = JSON.parse(fs.readFileSync(path.join(fadeDir, 'state.json'), 'utf8'));
        eq(fadeDisk0.version, 7, 'version 5 state.json upgraded to version 7');
        eq(fadeDisk0.saver.wakeFadeMs, 0, 'version 5 disk state gets wake fade off');

        // Invalid fade times are rejected and leave the saved value alone.
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'setSaverOptions', fadeMs: 700 });
        const fadeErr = await fadeHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
          'invalid fade time error', from, 3000
        );
        check(/fade time/i.test(fadeErr.payload.message), 'invalid fade error explains the choices');
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'getStatus' });
        status = await fadeHost.waitForStatus((s) => s.phase === 'ready', 'status after invalid fade', from, 3000);
        eq(status.screensaver.fadeMs, 500, 'invalid fade time leaves 0.5 seconds');
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'setSaverOptions', fadeMs: 1000 });
        status = await fadeHost.waitForStatus((s) => s.screensaver.fadeMs === 1000, 'custom fade time', from, 3000);
        eq(JSON.parse(fs.readFileSync(path.join(fadeDir, 'state.json'), 'utf8')).saver.fadeMs, 1000, 'custom fade time persisted');
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'setSaverOptions', fadeMs: 500 });
        await fadeHost.waitForStatus((s) => s.screensaver.fadeMs === 500, 'fade back to 0.5 seconds', from, 3000);
        eq(JSON.parse(fs.readFileSync(path.join(fadeDir, 'state.json'), 'utf8')).saver.fadeMs, 500, 'fade back to 0.5 seconds persisted');

        // Start the saver (main GIF to playlist item 1), then remove item 1 so
        // the next item (a GIF) appears with a full fade-out and fade-in.
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'startScreensaver' });
        await fadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 0 && s.screensaver.currentId === pngItemId,
          'fade saver item 1 ready', from, 12000
        );
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'removeSaverItem', id: pngItemId });
        status = await fadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.items.length === 2 &&
            s.screensaver.index === 0 && s.screensaver.currentId === gifItemId && s.gif && s.gif.kind === 'gif',
          'fade to GIF ready', from, 12000
        );
        const keyCtx = 'fadedeck-key-0-0';
        const fadeImages = fadeHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx);
        check(fadeImages.length >= 8, 'fade transition paints many brightness steps');
        const means = fadeImages.map((m) => meanDataUrlRgb(m.payload.image));
        let minIdx = 0;
        for (let i = 1; i < means.length; i++) if (means[i] < means[minIdx]) minIdx = i;
        check(minIdx >= 2, 'fade-out paints darker steps before black');
        check(means.length - 1 - minIdx >= 3, 'fade-in paints brighter steps after black');
        check(means[minIdx] < 1, 'fade reaches black between the two GIFs');
        let downSteps = 0;
        let upSteps = 0;
        for (let i = 1; i <= minIdx; i++) if (means[i] < means[i - 1] - 0.5) downSteps++;
        for (let i = minIdx + 1; i < means.length; i++) if (means[i] > means[i - 1] + 0.5) upSteps++;
        check(downSteps >= 3, 'fade-out brightness falls step by step');
        check(upSteps >= 3, 'fade-in brightness rises step by step');
        check(fadeImages[minIdx]._at - fadeImages[0]._at >= 120, 'fade-out takes about a quarter second');
        check(fadeImages[fadeImages.length - 1]._at - fadeImages[minIdx]._at >= 120, 'fade-in takes about a quarter second');
        eq(fadeHost.log.slice(from).filter((m) => m.event === 'setImage' && infoFade.has(m.context)).length, 0, 'fade never paints info slots');

        // With fade off, the next item is painted in one step.
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'setSaverOptions', fadeMs: 0 });
        await fadeHost.waitForStatus((s) => s.screensaver.fadeMs === 0, 'fade off', from, 3000);
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'removeSaverItem', id: gifItemId });
        status = await fadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.items.length === 1 &&
            s.screensaver.index === 0 && s.screensaver.currentId === jpgItemId && s.gif && s.gif.format === 'jpeg',
          'no-fade item ready', from, 12000
        );
        const noFadeImages = fadeHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx);
        eq(noFadeImages.length, 1, 'fade off paints the new item in one step');
        eq(JSON.parse(fs.readFileSync(path.join(fadeDir, 'state.json'), 'utf8')).saver.fadeMs, 0, 'fade off persisted');

        // Stop the saver, then change the main GIF: that change fades too.
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'stopScreensaver' });
        await fadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true,
          'fade host saver stopped', from, 12000
        );
        from = fadeHost.log.length;
        fadeHost.sendToPlugin({ type: 'setSaverOptions', fadeMs: 500 });
        await fadeHost.waitForStatus((s) => s.screensaver.fadeMs === 500, 'fade on again', from, 3000);
        from = fadeHost.log.length;
        await uploadViaPI(uploadGif, 'Main Fade.gif', 'main', fadeHost);
        status = await fadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.name === 'Main Fade.gif',
          'main GIF after fade', from, 12000
        );
        const mainFadeImages = fadeHost.log.slice(from).filter((m) => m.event === 'setImage' && m.context === keyCtx);
        check(mainFadeImages.length >= 8, 'main GIF change paints fade steps');
        const mainMeans = mainFadeImages.map((m) => meanDataUrlRgb(m.payload.image));
        let mainMin = 0;
        for (let i = 1; i < mainMeans.length; i++) if (mainMeans[i] < mainMeans[mainMin]) mainMin = i;
        check(mainMin >= 2 && mainMeans.length - 1 - mainMin >= 3, 'main GIF change fades out and back in');
        check(mainMeans[mainMin] < 1, 'main GIF change passes through black');
        eq(fadeHost.piRoutingErrors.length, 0, 'no PI routing errors in the fade host');
        eq(fadeHost.protocolError, null, 'no protocol errors in the fade host');
        fadeHost.closePi('pi-fade-1');
      } finally {
        await stopChild(fadeChild);
        await fadeHost.stop();
      }
    });

    await step('Fade from a dark screensaver: stop, upload and Use demo stay black then fade in', async () => {
      const darkFadeDir = path.join(tmpRoot, 'darkFadeData');
      fs.mkdirSync(path.join(darkFadeDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(darkFadeDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(darkFadeDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(darkFadeDir, 'media', `${gifItemId}.gif`), uploadGif);
      const darkFadeState = {
        version: 5, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: false, idleMinutes: 2, screenOffMinutes: 15, fadeMs: 500,
          items: [
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
            { id: gifItemId, name: 'Loop Animation.gif', kind: 'gif', format: 'gif', size: uploadGif.length, width: 200, height: 112, frames: 12, durationMs: 1200 },
          ],
        },
      };
      fs.writeFileSync(path.join(darkFadeDir, 'state.json'), JSON.stringify(darkFadeState));
      const darkFadeHost = new MockHost();
      await darkFadeHost.start();
      let darkFadeChild = null;
      try {
        const startFrom = darkFadeHost.log.length;
        darkFadeChild = spawnPlugin({ pluginDir, dataDir: darkFadeDir, tmpRoot, host: darkFadeHost, saverMs: 8000, idleMs: 3600000, screenOffMs: 450 });
        await darkFadeHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin dark fade host', startFrom, 8000);
        await darkFadeHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings dark fade host', startFrom, 3000);
        darkFadeHost.sendGlobalSettings(darkFadeState);
        const piFrom = darkFadeHost.log.length;
        darkFadeHost.openPi('pi-darkfade-1');
        darkFadeHost.sendToPlugin({ type: 'getStatus' });
        await darkFadeHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'dark fade host ready', piFrom, 30000);
        const infoDark = new Set();
        let from = darkFadeHost.log.length;
        appearRun(darkFadeHost, 'darkfade', infoDark);
        await darkFadeHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 15, 'dark fade host 15 keys', from, 15000);
        const keyCtx = 'darkfade-key-0-0';
        const keyMeans = (sliceFrom) => darkFadeHost.log.slice(sliceFrom)
          .filter((m) => m.event === 'setImage' && m.context === keyCtx)
          .map((m) => meanDataUrlRgb(m.payload.image));
        const startSaverAndWaitDark = async (label) => {
          const turn = darkFadeHost.log.length;
          darkFadeHost.sendToPlugin({ type: 'startScreensaver' });
          await darkFadeHost.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 0 && s.screensaver.currentId === pngItemId,
            label + ' saver ready', turn, 15000
          );
          await darkFadeHost.waitForStatus(
            (s) => s.screensaver.active === true && s.screensaver.displayOff === true,
            label + ' screen off', turn, 6000
          );
        };
        const checkDarkExit = (means, label) => {
          check(means.length >= 5, label + ' paints fade-in steps');
          check(means[0] < 1, label + ' starts from black, not the old saver picture');
          let rising = 0;
          for (let i = 1; i < means.length; i++) if (means[i] > means[i - 1] + 0.5) rising++;
          check(rising >= 3, label + ' brightens step by step');
          check(means[means.length - 1] > 10, label + ' ends on the new full-brightness picture');
          check(means[1] < means[means.length - 1] * 0.5, label + ' second step stays far below full brightness');
        };

        // 1. Panel Stop while the screen is dark.
        await startSaverAndWaitDark('stop');
        from = darkFadeHost.log.length;
        darkFadeHost.sendToPlugin({ type: 'stopScreensaver' });
        let status = await darkFadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true,
          'dark saver stopped', from, 15000
        );
        eq(status.screensaver.displayOff, false, 'stopping a dark saver clears displayOff');
        checkDarkExit(keyMeans(from), 'panel Stop from dark');

        // 2. A new main GIF upload while the screen is dark.
        await startSaverAndWaitDark('upload');
        from = darkFadeHost.log.length;
        await uploadViaPI(uploadGif, 'Dark Upload.gif', 'main', darkFadeHost);
        status = await darkFadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.name === 'Dark Upload.gif',
          'dark saver uploaded main', from, 15000
        );
        eq(status.screensaver.displayOff, false, 'upload from dark clears displayOff');
        checkDarkExit(keyMeans(from), 'main upload from dark');

        // 3. Use demo while the screen is dark.
        await startSaverAndWaitDark('demo');
        from = darkFadeHost.log.length;
        darkFadeHost.sendToPlugin({ type: 'useDemo' });
        status = await darkFadeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true && s.main.demo === true,
          'dark saver switched to demo', from, 15000
        );
        eq(status.screensaver.displayOff, false, 'Use demo from dark clears displayOff');
        checkDarkExit(keyMeans(from), 'Use demo from dark');
        eq(darkFadeHost.log.slice(from).filter((m) => m.event === 'setImage' && infoDark.has(m.context)).length, 0, 'dark exit fades never paint info slots');
        eq(darkFadeHost.piRoutingErrors.length, 0, 'no PI routing errors in the dark fade host');
        eq(darkFadeHost.protocolError, null, 'no protocol errors in the dark fade host');
        darkFadeHost.closePi('pi-darkfade-1');
      } finally {
        await stopChild(darkFadeChild);
        await darkFadeHost.stop();
      }
    });

    await step('Screen off while the screensaver runs: black keys after the timeout, tap wakes it without stopping', async () => {
      const offDir = path.join(tmpRoot, 'offData');
      fs.mkdirSync(path.join(offDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(offDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(offDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(offDir, 'media', `${gifItemId}.gif`), uploadGif);
      const offState = {
        version: 4, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: false, idleMinutes: 2, screenOffMinutes: 15,
          items: [
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
            { id: gifItemId, name: 'Loop Animation.gif', kind: 'gif', format: 'gif', size: uploadGif.length, width: 200, height: 112, frames: 12, durationMs: 1200 },
          ],
        },
      };
      fs.writeFileSync(path.join(offDir, 'state.json'), JSON.stringify(offState));
      const offHost = new MockHost();
      await offHost.start();
      let offChild = null;
      try {
        const startFrom = offHost.log.length;
        offChild = spawnPlugin({ pluginDir, dataDir: offDir, tmpRoot, host: offHost, saverMs: 8000, idleMs: 3600000, screenOffMs: 1000 });
        await offHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin off host', startFrom, 8000);
        await offHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings off host', startFrom, 3000);
        offHost.sendGlobalSettings(offState);
        const piFrom = offHost.log.length;
        offHost.openPi('pi-off-1');
        offHost.sendToPlugin({ type: 'getStatus' });
        await offHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'off host ready', piFrom, 30000);
        const infoOff = new Set();
        let from = offHost.log.length;
        appearRun(offHost, 'offrun', infoOff);
        let status = await offHost.waitForStatus(
          (s) => s.phase === 'ready' && s.coverage.used === 15 && s.screensaver.idleArmed === false,
          'off host 15 keys ready', from, 15000
        );
        eq(status.screensaver.screenOffMinutes, 15, 'saved screen-off time is 15 minutes');
        eq(status.screensaver.maxScreenOffMinutes, 1440, 'screen-off limit is 24 hours');
        eq(status.screensaver.fadeMs, 500, 'version 4 state gets a 0.5 second fade time');
        eq(status.screensaver.wakeFadeMs, 0, 'version 4 state gets wake fade off');
        const offDisk = JSON.parse(fs.readFileSync(path.join(offDir, 'state.json'), 'utf8'));
        eq(offDisk.version, 7, 'version 4 state.json upgraded to version 7');
        eq(offDisk.saver.fadeMs, 500, 'version 4 disk state gets a 0.5 second fade time');
        eq(offDisk.saver.wakeFadeMs, 0, 'version 4 disk state gets wake fade off');
        eq(status.screensaver.displayOff, false, 'screen is on before the screensaver starts');
        eq(status.screensaver.screenOffInMs, 0, 'no screen-off countdown while the screensaver is off');

        // Start the screensaver and wait for the screen-off timer (test override 1000 ms).
        from = offHost.log.length;
        offHost.sendToPlugin({ type: 'startScreensaver' });
        status = await offHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 0 && s.screensaver.currentId === pngItemId,
          'off host screensaver ready', from, 10000
        );
        check(status.screensaver.screenOffInMs > 0, 'screen-off countdown runs with the screensaver');
        const offFrom = offHost.log.length;
        status = await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === true,
          'screen turns off by itself', offFrom, 6000
        );
        eq(status.screensaver.screenOffInMs, 0, 'screen-off countdown clears when the screen is off');
        eq(status.screensaver.running, true, 'screensaver stays running while the screen is off');
        const offImages = await waitUntil(() => {
          const imgs = offHost.log.slice(offFrom).filter((m) => m.event === 'setImage' && isKeyContext(m.context));
          return new Set(imgs.map((m) => m.context)).size >= 15 ? imgs : null;
        }, 3000, 'screen-off key batch');
        eq(new Set(offImages.map((m) => m.context)).size, 15, 'screen off reaches 15 keys');
        let blackTiles = 0;
        for (const m of offImages) {
          const decoded = decodeDataUrlPng(m.payload.image);
          const png = require('pngjs').PNG.sync.read(decoded.buf);
          let allBlack = png.width === 144 && png.height === 144;
          for (let i = 0; allBlack && i < png.data.length; i += 4) {
            if (png.data[i] !== 0 || png.data[i + 1] !== 0 || png.data[i + 2] !== 0 || png.data[i + 3] !== 255) allBlack = false;
          }
          if (allBlack) blackTiles++;
        }
        eq(blackTiles, 15, 'each screen-off tile is opaque black at 144x144');
        eq(offHost.log.slice(offFrom).filter((m) => m.event === 'setImage' && infoOff.has(m.context)).length, 0, 'screen off never paints info slots');

        // Nothing is repainted while the screen is off.
        await sleep(600);
        eq(offHost.log.slice(offFrom).filter((m) => m.event === 'setImage' && isKeyContext(m.context)).length, offImages.length, 'no frames or playlist changes while the screen is off');

        // Removing the current item while dark builds the next item (a GIF) but keeps painting black.
        const removeFrom = offHost.log.length;
        offHost.sendToPlugin({ type: 'removeSaverItem', id: pngItemId });
        status = await offHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.displayOff === true &&
            s.screensaver.items.length === 1 && s.screensaver.currentId === gifItemId && s.gif && s.gif.name === 'Loop Animation.gif',
          'next item prepared while the screen is off', removeFrom, 10000
        );
        const darkPaint = offHost.log.slice(removeFrom).filter((m) => m.event === 'setImage' && isKeyContext(m.context));
        check(darkPaint.length >= 15, 'the next item is painted black while the screen stays off');
        let allDark = true;
        for (const m of darkPaint.slice(0, 15)) {
          const png = require('pngjs').PNG.sync.read(decodeDataUrlPng(m.payload.image).buf);
          for (let i = 0; i < png.data.length; i += 4) {
            if (png.data[i] !== 0 || png.data[i + 1] !== 0 || png.data[i + 2] !== 0 || png.data[i + 3] !== 255) { allDark = false; break; }
          }
        }
        check(allDark, 'rebuilt tiles stay opaque black while the screen is off');

        // A tap wakes the screensaver with the frame picture. The same tap does not count as a stop press.
        const wakeFrom = offHost.log.length;
        offHost.send({ event: 'keyDown', action: TILE_UUID, context: 'offrun-key-2-1', payload: {} });
        offHost.send({ event: 'keyUp', action: TILE_UUID, context: 'offrun-key-2-1', payload: {} });
        status = await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === false && s.screensaver.pressCount === 0 && s.phase === 'ready',
          'tap wakes the screensaver', wakeFrom, 4000
        );
        eq(status.screensaver.running, true, 'tap wake keeps the screensaver running');
        eq(status.screensaver.screenOffMinutes, 15, 'tap wake keeps the screen-off setting');
        check(status.screensaver.nextChangeMs > 7500 && status.screensaver.nextChangeMs <= 8000, 'the new GIF gets a full playlist interval after wake');
        check(status.screensaver.screenOffInMs > 0, 'screen-off countdown starts again after wake');
        const wakeBatch = await waitUntil(() => findFullFrameBatch(offHost, wakeFrom, 'offrun'), 3000, 'frame batch after wake');
        const wakePng = decodeDataUrlPng(wakeBatch[0].payload.image);
        check(wakePng.width === 144 && wakePng.height === 144, 'wake repaints 144x144 frame tiles');
        await sleep(1100);
        const checkFrom = offHost.log.length;
        offHost.sendToPlugin({ type: 'getStatus' });
        status = await offHost.waitForStatus(() => true, 'status after wake guard', checkFrom, 3000);
        eq(status.screensaver.pressCount, 0, 'the waking tap is not counted as a stop press');
        eq(status.screensaver.active, true, 'the screensaver stays on after a waking tap');
        eq(status.screensaver.displayOff, true, 'the screen turns off again after the wake timeout');
        eq(status.screensaver.screenOffInMs, 0, 'screen-off countdown clears again');

        // Choosing Never while the screen is off wakes it at once and stops the timer.
        from = offHost.log.length;
        offHost.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 0 });
        status = await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === false && s.screensaver.screenOffMinutes === 0 && s.screensaver.pressCount === 0,
          'Never wakes the screen', from, 4000
        );
        eq(status.screensaver.screenOffInMs, 0, 'Never clears the screen-off countdown');
        await sleep(950);
        const neverFrom = offHost.log.length;
        offHost.sendToPlugin({ type: 'getStatus' });
        status = await offHost.waitForStatus(() => true, 'status with screen-off Never', neverFrom, 3000);
        eq(status.screensaver.displayOff, false, 'screen stays on when screen-off is Never');
        eq(status.screensaver.active, true, 'screensaver stays on when screen-off is Never');

        // Back to 15 minutes (test override): it turns off again. A held keyDown wakes it; its late keyUp must not count.
        from = offHost.log.length;
        offHost.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 15 });
        await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === true && s.screensaver.screenOffMinutes === 15,
          'screen turns off again after 15 is set', from, 5000
        );
        const heldFrom = offHost.log.length;
        offHost.send({ event: 'keyDown', action: TILE_UUID, context: 'offrun-key-0-0', payload: {} });
        await sleep(400); // hold the key longer than the 250 ms wake guard
        offHost.send({ event: 'keyUpCord', device: 'CN001V3Device', payload: { coordinates: { x: 0, y: 0 }, size: { width: 144, height: 144 } }, isInMultiAction: false });
        offHost.send({ event: 'stopBackground', device: 'CN001V3Device', payload: {} });
        offHost.send({ event: 'keyUp', action: TILE_UUID, context: 'offrun-key-0-0', payload: {} });
        status = await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === false && s.screensaver.pressCount === 0,
          'held tap wakes the screensaver', heldFrom, 4000
        );
        const holdCheckFrom = offHost.log.length;
        offHost.sendToPlugin({ type: 'getStatus' });
        status = await offHost.waitForStatus(() => true, 'status after held wake', holdCheckFrom, 3000);
        eq(status.screensaver.pressCount, 0, 'the held waking tap is not counted as a stop press');
        eq(status.screensaver.active, true, 'the screensaver stays on after a held waking tap');

        // Wait for the screen to turn off again, then wake with a quick tap and double-click to stop.
        from = offHost.log.length;
        await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === true,
          'screen turns off after the held wake', from, 5000
        );
        const wake2From = offHost.log.length;
        offHost.send({ event: 'keyDown', action: TILE_UUID, context: 'offrun-key-0-0', payload: {} });
        offHost.send({ event: 'keyUp', action: TILE_UUID, context: 'offrun-key-0-0', payload: {} });
        status = await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === false && s.screensaver.pressCount === 0,
          'quick tap wakes the screensaver', wake2From, 4000
        );
        await sleep(350); // past the 250 ms wake guard, inside the screen-off timeout
        let pressFrom = offHost.log.length;
        offHost.send({ event: 'keyUp', action: TILE_UUID, context: 'offrun-key-0-0', payload: {} });
        status = await offHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.pressCount === 1,
          'first click after wake', pressFrom, 3000
        );
        eq(status.screensaver.displayOff, false, 'click after wake keeps the screen on');
        pressFrom = offHost.log.length;
        await sleep(150);
        offHost.send({ event: 'keyUp', action: TILE_UUID, context: 'offrun-key-1-0', payload: {} });
        status = await offHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true,
          'double-click stops the screensaver after wake', pressFrom, 40000
        );
        eq(status.screensaver.displayOff, false, 'stopping the screensaver clears the screen-off state');
        eq(status.screensaver.screenOffInMs, 0, 'stopping the screensaver clears the screen-off countdown');
        eq(status.screensaver.running, false, 'stopping saves running=false');
        check(offHost.log.slice(pressFrom).some((m) => m.event === 'setImage' && isKeyContext(m.context)), 'main GIF repaints after the screensaver stops');
        eq(offHost.piRoutingErrors.length, 0, 'no PI routing errors in the screen-off host');
        eq(offHost.protocolError, null, 'no protocol errors in the screen-off host');
        offHost.closePi('pi-off-1');
      } finally {
        await stopChild(offChild);
        await offHost.stop();
      }
    });

    await step('Wake fade: an optional fade-in when a tap wakes a dark screensaver', async () => {
      const wakeDir = path.join(tmpRoot, 'wakeFadeData');
      fs.mkdirSync(path.join(wakeDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(wakeDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(wakeDir, 'media', `${pngItemId}.png`), pngFixture);
      const wakeState = {
        version: 6, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: false, idleMinutes: 2,
          screenOffMinutes: 15, fadeMs: 0, wakeFadeMs: 0,
          items: [
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
          ],
        },
      };
      fs.writeFileSync(path.join(wakeDir, 'state.json'), JSON.stringify(wakeState));
      const wakeHost = new MockHost();
      await wakeHost.start();
      let wakeChild = null;
      try {
        const startFrom = wakeHost.log.length;
        wakeChild = spawnPlugin({ pluginDir, dataDir: wakeDir, tmpRoot, host: wakeHost, saverMs: 8000, idleMs: 3600000, screenOffMs: 1500 });
        await wakeHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin wake fade host', startFrom, 8000);
        await wakeHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings wake fade host', startFrom, 3000);
        wakeHost.sendGlobalSettings(wakeState);
        const piFrom = wakeHost.log.length;
        wakeHost.openPi('pi-wakefade-1');
        wakeHost.sendToPlugin({ type: 'getStatus' });
        await wakeHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'wake fade host ready', piFrom, 30000);
        const infoWake = new Set();
        let from = wakeHost.log.length;
        appearRun(wakeHost, 'wakefade', infoWake);
        let status = await wakeHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 15, 'wake fade host 15 keys', from, 15000);
        eq(status.screensaver.fadeMs, 0, 'GIF-change fade stays off in the wake fade host');
        eq(status.screensaver.wakeFadeMs, 0, 'wake fade starts off');
        const keyCtx = 'wakefade-key-0-0';
        const wakeImgs = (sliceFrom) => wakeHost.log.slice(sliceFrom)
          .filter((m) => m.event === 'setImage' && m.context === keyCtx);
        const startAndWaitDark = async (label) => {
          const turn = wakeHost.log.length;
          wakeHost.sendToPlugin({ type: 'startScreensaver' });
          await wakeHost.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.currentId === pngItemId && s.screensaver.displayOff === false,
            label + ' saver ready', turn, 8000
          );
          await wakeHost.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.displayOff === true,
            label + ' screen off', turn, 6000
          );
        };

        // Invalid wake fade values are rejected and leave the saved value alone.
        from = wakeHost.log.length;
        wakeHost.sendToPlugin({ type: 'setSaverOptions', wakeFadeMs: 700 });
        const wakeErr = await wakeHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
          'invalid wake fade error', from, 3000
        );
        check(/wake fade/i.test(wakeErr.payload.message), 'invalid wake fade error explains the choices');
        from = wakeHost.log.length;
        wakeHost.sendToPlugin({ type: 'getStatus' });
        status = await wakeHost.waitForStatus((s) => s.phase === 'ready', 'status after invalid wake fade', from, 3000);
        eq(status.screensaver.wakeFadeMs, 0, 'invalid wake fade leaves it Off');
        eq(JSON.parse(fs.readFileSync(path.join(wakeDir, 'state.json'), 'utf8')).saver.wakeFadeMs, 0, 'invalid wake fade does not change saved state');

        // Off by default: tap wake paints the full picture in one step.
        await startAndWaitDark('default off');
        from = wakeHost.log.length;
        wakeHost.send({ event: 'keyDown', action: TILE_UUID, context: keyCtx, payload: {} });
        wakeHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        status = await wakeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.displayOff === false && s.screensaver.pressCount === 0,
          'tap wakes with wake fade off', from, 4000
        );
        let imgs = wakeImgs(from);
        eq(imgs.length, 1, 'wake fade Off paints the picture in one step');
        check(meanDataUrlRgb(imgs[0].payload.image) > 10, 'wake fade Off paints the full-brightness picture at once');
        eq(wakeHost.log.slice(from).filter((m) => m.event === 'setImage' && infoWake.has(m.context)).length, 0, 'wake fade Off never paints info slots');

        // Choose 0.5 seconds and save it; it works even with the GIF-change fade off.
        from = wakeHost.log.length;
        wakeHost.sendToPlugin({ type: 'setSaverOptions', wakeFadeMs: 500 });
        status = await wakeHost.waitForStatus((s) => s.screensaver.wakeFadeMs === 500, 'wake fade 0.5 seconds', from, 3000);
        eq(JSON.parse(fs.readFileSync(path.join(wakeDir, 'state.json'), 'utf8')).saver.wakeFadeMs, 500, 'wake fade 0.5 seconds persisted');
        await wakeHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === true,
          'screen off before wake fade', from, 6000
        );
        from = wakeHost.log.length;
        wakeHost.send({ event: 'keyDown', action: TILE_UUID, context: keyCtx, payload: {} });
        await waitUntil(() => wakeImgs(from).length >= 14, 2500, 'wake fade steps');
        await sleep(120);
        wakeHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        imgs = wakeImgs(from);
        const means = imgs.map((m) => meanDataUrlRgb(m.payload.image));
        check(means.length >= 8, 'wake fade paints many brightness steps');
        check(means[0] < 1, 'wake fade starts black after the tap');
        let rising = 0;
        for (let i = 1; i < means.length; i++) if (means[i] > means[i - 1] + 0.5) rising++;
        check(rising >= 3, 'wake fade brightens step by step');
        check(means[means.length - 1] > 10, 'wake fade ends on the full-brightness picture');
        check(means[1] < means[means.length - 1] * 0.5, 'second wake fade step stays far below full brightness');
        check(imgs[imgs.length - 1]._at - imgs[0]._at >= 350, 'wake fade takes about the chosen half second');
        eq(wakeHost.log.slice(from).filter((m) => m.event === 'setImage' && infoWake.has(m.context)).length, 0, 'wake fade never paints info slots');
        await sleep(300);
        from = wakeHost.log.length;
        wakeHost.sendToPlugin({ type: 'getStatus' });
        status = await wakeHost.waitForStatus(() => true, 'status after wake fade', from, 3000);
        eq(status.screensaver.active, true, 'wake fade keeps the screensaver running');
        eq(status.screensaver.displayOff, false, 'wake fade leaves the screen on');
        eq(status.screensaver.pressCount, 0, 'the waking tap is not counted as a stop press during wake fade');
        check(status.screensaver.screenOffInMs > 0, 'screen-off countdown restarts after wake fade');
        check(status.screensaver.nextChangeMs > 0, 'playlist countdown runs after wake fade');

        // Changing screen-off to Never wakes at once, without the tap fade.
        await wakeHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.displayOff === true,
          'screen off before settings wake', from, 6000
        );
        const settingsFrom = wakeHost.log.length;
        wakeHost.sendToPlugin({ type: 'setSaverOptions', screenOffMinutes: 0 });
        status = await wakeHost.waitForStatus(
          (s) => s.screensaver.active === true && s.screensaver.screenOffMinutes === 0 && s.screensaver.displayOff === false,
          'Never wakes with wake fade on', settingsFrom, 4000
        );
        await sleep(120);
        const settingsImgs = wakeImgs(settingsFrom);
        eq(settingsImgs.length, 1, 'settings wake paints the picture in one step, not the tap fade');
        check(meanDataUrlRgb(settingsImgs[0].payload.image) > 10, 'settings wake paints full brightness at once');
        eq(status.screensaver.wakeFadeMs, 500, 'Never wake keeps the wake fade setting');

        from = wakeHost.log.length;
        wakeHost.sendToPlugin({ type: 'stopScreensaver' });
        await wakeHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true,
          'wake fade saver stopped', from, 10000
        );
        eq(wakeHost.log.slice(from).filter((m) => m.event === 'setImage' && infoWake.has(m.context)).length, 0, 'wake fade steps never paint info slots');
        eq(wakeHost.piRoutingErrors.length, 0, 'no PI routing errors in the wake fade host');
        eq(wakeHost.protocolError, null, 'no protocol errors in the wake fade host');
        wakeHost.closePi('pi-wakefade-1');
      } finally {
        await stopChild(wakeChild);
        await wakeHost.stop();
      }
    });

    await step('Wake fade on an animated GIF: frozen frame, resume, and mid-fade cancellations', async () => {
      const wakeGifDir = path.join(tmpRoot, 'wakeGifData');
      fs.mkdirSync(path.join(wakeGifDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(wakeGifDir, 'gifs'), { recursive: true });
      const wakeGifPalette = [0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0xff00ff, 0x00ffff, 0xffffff, 0x000000];
      const wakeGif = makeGif({
        width: 160, height: 96, palette: wakeGifPalette, loop: 0,
        frames: wakeGifPalette.slice(0, 5).map((_, i) => ({ pixels: Buffer.alloc(160 * 96, i), delay: 40, disposal: 1 })),
      });
      const wakeGifId = crypto.createHash('sha256').update(wakeGif).digest('hex').slice(0, 24);
      fs.writeFileSync(path.join(wakeGifDir, 'media', `${wakeGifId}.gif`), wakeGif);
      fs.writeFileSync(path.join(wakeGifDir, 'media', `${pngItemId}.png`), pngFixture);
      const wakeGifItem = {
        id: wakeGifId, name: 'Slow Color.gif', kind: 'gif', format: 'gif', size: wakeGif.length,
        width: 160, height: 96, frames: 5, durationMs: 2000,
      };
      const wakePngItem = {
        id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length,
        width: 96, height: 64, frames: 1, durationMs: 0,
      };
      const wakeGifState = {
        version: 6, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: false, idleMinutes: 2,
          screenOffMinutes: 15, fadeMs: 0, wakeFadeMs: 500, items: [wakeGifItem, wakePngItem],
        },
      };
      fs.writeFileSync(path.join(wakeGifDir, 'state.json'), JSON.stringify(wakeGifState));
      const wakeGifHost = new MockHost();
      await wakeGifHost.start();
      let wakeGifChild = null;
      try {
        const startFrom = wakeGifHost.log.length;
        wakeGifChild = spawnPlugin({ pluginDir, dataDir: wakeGifDir, tmpRoot, host: wakeGifHost, saverMs: 8000, idleMs: 3600000, screenOffMs: 1400 });
        await wakeGifHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin wake GIF host', startFrom, 8000);
        await wakeGifHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings wake GIF host', startFrom, 3000);
        wakeGifHost.sendGlobalSettings(wakeGifState);
        const piFrom = wakeGifHost.log.length;
        wakeGifHost.openPi('pi-wakegif-1');
        wakeGifHost.sendToPlugin({ type: 'getStatus' });
        await wakeGifHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'wake GIF host ready', piFrom, 30000);
        const infoGif = new Set();
        let from = wakeGifHost.log.length;
        appearRun(wakeGifHost, 'wakegif', infoGif);
        await wakeGifHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 15, 'wake GIF host 15 keys', from, 15000);
        const keyCtx = 'wakegif-key-2-1';
        const gifImgs = (sliceFrom) => wakeGifHost.log.slice(sliceFrom)
          .filter((m) => m.event === 'setImage' && m.context === keyCtx);
        const gifMean = (m) => meanDataUrlRgb(m.payload.image);
        const startGifAndWaitDark = async (label) => {
          const turn = wakeGifHost.log.length;
          wakeGifHost.sendToPlugin({ type: 'startScreensaver' });
          await wakeGifHost.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.index === 0 && s.screensaver.currentId === wakeGifId && s.screensaver.displayOff === false,
            label + ' GIF saver ready', turn, 10000
          );
          await wakeGifHost.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.displayOff === true,
            label + ' screen off', turn, 6000
          );
          const before = gifImgs(turn);
          const nonBlack = before.filter((m) => gifMean(m) > 5);
          return { frozen: nonBlack[nonBlack.length - 1], nonBlack };
        };

        // 1. A frozen frame from the middle of the GIF fades in, then the GIF animates again.
        let info = await startGifAndWaitDark('GIF frozen');
        check(info.nonBlack.length >= 2, 'the GIF advances before the screen turns off');
        check(info.frozen && info.nonBlack[0].payload.image !== info.frozen.payload.image, 'the frozen GIF frame is a non-zero frame');
        from = wakeGifHost.log.length;
        wakeGifHost.send({ event: 'keyDown', action: TILE_UUID, context: keyCtx, payload: {} });
        wakeGifHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await waitUntil(() => gifImgs(from).length >= 14, 2500, 'GIF wake fade steps');
        await sleep(150);
        let imgs = gifImgs(from);
        check(gifMean(imgs[0]) < 1, 'GIF wake fade starts black');
        eq(imgs[imgs.length - 1].payload.image, info.frozen.payload.image, 'wake fade ends on the frozen GIF frame');
        let gifRising = 0;
        for (let i = 1; i < imgs.length; i++) if (gifMean(imgs[i]) > gifMean(imgs[i - 1]) + 0.5) gifRising++;
        check(gifRising >= 3, 'GIF wake fade brightens step by step');
        const resumeFrom = imgs.length;
        await waitUntil(() => gifImgs(from).slice(resumeFrom).some((m) => gifMean(m) > 5 && m.payload.image !== info.frozen.payload.image), 2500, 'GIF animation resumes after wake fade');
        check(true, 'GIF animation resumes after the wake fade ends');
        from = wakeGifHost.log.length;
        wakeGifHost.sendToPlugin({ type: 'stopScreensaver' });
        await wakeGifHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true,
          'GIF wake fade saver stopped', from, 10000
        );

        // 2. The screen turns off again during a 2 s wake fade: the fade stops and never reaches the full frame.
        from = wakeGifHost.log.length;
        wakeGifHost.sendToPlugin({ type: 'setSaverOptions', wakeFadeMs: 2000 });
        await wakeGifHost.waitForStatus((s) => s.screensaver.wakeFadeMs === 2000, 'wake fade 2 seconds', from, 3000);
        info = await startGifAndWaitDark('dark again');
        const frozenAgain = info.frozen;
        from = wakeGifHost.log.length;
        wakeGifHost.send({ event: 'keyDown', action: TILE_UUID, context: keyCtx, payload: {} });
        wakeGifHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await wakeGifHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.displayOff === true && s.screensaver.wakeFadeMs === 2000,
          'screen turns off again during wake fade', from, 5000
        );
        imgs = gifImgs(from);
        check(gifMean(imgs[0]) < 1, '2 s wake fade starts black');
        check(imgs.filter((m) => gifMean(m) > 0.5).length >= 3, 'partial wake fade steps paint before the screen turns off again');
        check(!imgs.some((m) => m.payload.image === frozenAgain.payload.image), 'the interrupted wake fade never reaches the full frozen frame');
        check(gifMean(imgs[imgs.length - 1]) < 1, 'the screen turns black again at the end of the interrupted fade');
        const countAtDark = imgs.length;
        await sleep(800);
        eq(gifImgs(from).length, countAtDark, 'no wake fade step arrives after the screen turns off again');
        from = wakeGifHost.log.length;
        wakeGifHost.sendToPlugin({ type: 'stopScreensaver' });
        await wakeGifHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.screensaver.displayOff === false && s.gif && s.gif.demo === true,
          'dark again saver stopped', from, 10000
        );

        // 3. A double-click during the wake fade stops the screensaver and cancels the fade.
        info = await startGifAndWaitDark('double-click mid-fade');
        const frozenClick = info.frozen;
        from = wakeGifHost.log.length;
        wakeGifHost.send({ event: 'keyDown', action: TILE_UUID, context: keyCtx, payload: {} });
        wakeGifHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await sleep(350); // past the wake guard, still early in the 2 s fade
        await waitUntil(() => gifImgs(from).length >= 3, 1000, 'GIF wake fade steps before double-click');
        wakeGifHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await wakeGifHost.waitForStatus((s) => s.screensaver.active === true && s.screensaver.pressCount === 1, 'mid-fade first click', from, 3000);
        const stopClickFrom = wakeGifHost.log.length;
        wakeGifHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        let status = await wakeGifHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.screensaver.displayOff === false && s.gif && s.gif.demo === true,
          'double-click stops during wake fade', stopClickFrom, 10000
        );
        eq(status.screensaver.pressCount, 0, 'double-click stop clears the press count during wake fade');
        imgs = gifImgs(from);
        check(!imgs.some((m) => m.payload.image === frozenClick.payload.image), 'double-click mid-fade stops the fade before the full frozen frame');
        check(gifMean(imgs[imgs.length - 1]) > 10, 'double-click mid-fade paints the main GIF at full brightness');

        // 4. Removing the current playlist item during the wake fade rebuilds the next item and cancels the fade.
        info = await startGifAndWaitDark('remove item mid-fade');
        const frozenRemove = info.frozen;
        from = wakeGifHost.log.length;
        wakeGifHost.send({ event: 'keyDown', action: TILE_UUID, context: keyCtx, payload: {} });
        wakeGifHost.send({ event: 'keyUp', action: TILE_UUID, context: keyCtx, payload: {} });
        await waitUntil(() => gifImgs(from).length >= 3, 1000, 'GIF wake fade steps before rebuild');
        wakeGifHost.sendToPlugin({ type: 'removeSaverItem', id: wakeGifId });
        status = await wakeGifHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.items.length === 1 && s.screensaver.currentId === pngItemId && s.screensaver.displayOff === false,
          'removing the current item rebuilds the PNG during wake fade', from, 10000
        );
        eq(status.screensaver.wakeFadeMs, 2000, 'removing the current item keeps the wake fade setting');
        imgs = gifImgs(from);
        check(!imgs.some((m) => m.payload.image === frozenRemove.payload.image), 'rebuild mid-fade cancels the GIF wake fade before the full frame');
        check(gifMean(imgs[imgs.length - 1]) > 10, 'rebuild mid-fade paints the next playlist image at full brightness');
        const countAfterRebuild = imgs.length;
        await sleep(250);
        eq(gifImgs(from).length, countAfterRebuild, 'no cancelled GIF fade step arrives after the rebuild');
        from = wakeGifHost.log.length;
        wakeGifHost.sendToPlugin({ type: 'stopScreensaver' });
        await wakeGifHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true,
          'wake GIF saver stopped', from, 10000
        );
        eq(wakeGifHost.log.slice(startFrom).filter((m) => m.event === 'setImage' && infoGif.has(m.context)).length, 0, 'wake fade GIF and cancellation runs never paint info slots');
        eq(wakeGifHost.piRoutingErrors.length, 0, 'no PI routing errors in the wake GIF host');
        eq(wakeGifHost.protocolError, null, 'no protocol errors in the wake GIF host');
        wakeGifHost.closePi('pi-wakegif-1');
      } finally {
        await stopChild(wakeGifChild);
        await wakeGifHost.stop();
      }
    });

    await step('Shuffle order, per-item display time and per-item fit', async () => {
      const shufDir = path.join(tmpRoot, 'shuffleData');
      fs.mkdirSync(path.join(shufDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(shufDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(shufDir, 'media', `${gifItemId}.gif`), uploadGif);
      fs.writeFileSync(path.join(shufDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(shufDir, 'media', `${jpgItemId}.jpg`), jpgFixture);
      const shufState = {
        version: 7, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: false, shuffle: true, idleMinutes: 2,
          screenOffMinutes: 15, fadeMs: 0, wakeFadeMs: 0,
          items: [
            { id: gifItemId, name: 'Loop Animation.gif', kind: 'gif', format: 'gif', size: uploadGif.length, width: 200, height: 112, frames: 12, durationMs: 1200, intervalSec: 30, fit: 'fit' },
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
            { id: jpgItemId, name: 'Warm Photo.jpg', kind: 'image', format: 'jpeg', size: jpgFixture.length, width: 80, height: 60, frames: 1, durationMs: 0, fit: 'fill' },
          ],
        },
      };
      fs.writeFileSync(path.join(shufDir, 'state.json'), JSON.stringify(shufState));
      const shufHost = new MockHost();
      await shufHost.start();
      let shufChild = null;
      try {
        const startFrom = shufHost.log.length;
        shufChild = spawnPlugin({ pluginDir, dataDir: shufDir, tmpRoot, host: shufHost, saverMs: 500, itemMs: 1500, idleMs: 3600000 });
        await shufHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'shuffle register', startFrom, 8000);
        await shufHost.waitFor((m) => m.event === 'getGlobalSettings', 'shuffle getGlobal', startFrom, 3000);
        shufHost.sendGlobalSettings(shufState);
        const piFrom = shufHost.log.length;
        shufHost.openPi('pi-shuffle');
        shufHost.sendToPlugin({ type: 'getStatus' });
        await shufHost.waitForStatus((s) => s.phase === 'ready' && s.screensaver.items.length === 3, 'shuffle ready', piFrom, 30000);
        const infoShuf = new Set();
        let from = shufHost.log.length;
        appearRun(shufHost, 'shufdeck', infoShuf);
        let status = await shufHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 15, 'shuffle 15 keys', from, 15000);
        eq(status.screensaver.shuffle, true, 'saved shuffle setting is reported');
        eq(status.screensaver.items[0].intervalSec, 30, 'per-item interval saved');
        eq(status.screensaver.items[0].fit, 'fit', 'per-item fit saved');
        eq(status.screensaver.items[1].intervalSec, undefined, 'default item has no interval override');
        eq(status.screensaver.items[2].fit, 'fill', 'explicit fill override saved');
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'setSaverItemOptions', id: gifItemId, intervalSec: 45 });
        let err = await shufHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
          'shuffle interval error', from, 3000
        );
        check(/Default, 30 seconds/.test(err.payload.message), 'invalid item interval explains the choices');
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'setSaverItemOptions', id: pngItemId, fit: 'zoom' });
        err = await shufHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
          'shuffle fit error', from, 3000
        );
        check(/Default, Fill, or Fit/.test(err.payload.message), 'invalid item fit explains the choices');
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'setSaverOptions', shuffle: false });
        status = await shufHost.waitForStatus((s) => s.screensaver.shuffle === false, 'shuffle off', from, 3000);
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'startScreensaver' });
        status = await shufHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.currentId === gifItemId,
          'saver item 0', from, 12000
        );
        eq(status.gif.fit, 'fit', 'current item fit override renders with Fit');
        check(status.screensaver.nextChangeMs > 1000, 'per-item override time is longer than the default test interval');
        const remainingBefore = status.screensaver.nextChangeMs;
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'setSaverOptions', intervalSec: 300 });
        status = await shufHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.intervalSec === 300,
          'global interval 300', from, 3000
        );
        check(status.screensaver.nextChangeMs > 700 && status.screensaver.nextChangeMs <= remainingBefore + 40,
          'global interval change keeps the per-item countdown running');
        from = shufHost.log.length;
        status = await shufHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.currentId === pngItemId,
          'saver item 1', from, 8000
        );
        eq(status.gif.fit, 'fill', 'item without fit override uses the global Fit');
        check(status.screensaver.nextChangeMs <= 1000, 'item without time override uses the global test interval');
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'setSaverItemOptions', id: pngItemId, fit: 'fit' });
        status = await shufHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.currentId === pngItemId && s.gif && s.gif.fit === 'fit',
          'PNG fit override live', from, 12000
        );
        eq(status.screensaver.items[1].fit, 'fit', 'PNG fit override saved');
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'setSaverItemOptions', id: pngItemId, fit: null });
        status = await shufHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.currentId === pngItemId && s.gif && s.gif.fit === 'fill',
          'PNG fit reset', from, 12000
        );
        eq('fit' in status.screensaver.items[1], false, 'fit override cleared');
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'stopScreensaver' });
        await shufHost.waitForStatus((s) => s.phase === 'ready' && s.screensaver.active === false, 'shuffle stop', from, 12000);
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'setSaverOptions', shuffle: true });
        await shufHost.waitForStatus((s) => s.screensaver.shuffle === true, 'shuffle on again', from, 3000);
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'startScreensaver' });
        let cur = await shufHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.currentId,
          'shuffle start', from, 12000
        );
        const seq = [cur.screensaver.currentId];
        while (seq.length < 7) {
          const wantBefore = cur.screensaver.currentId;
          const waitFrom = shufHost.log.length;
          const next = await shufHost.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.currentId && s.screensaver.currentId !== wantBefore,
            'shuffle advance', waitFrom, 12000
          );
          seq.push(next.screensaver.currentId);
          cur = next;
        }
        eq(new Set(seq.slice(0, 3)).size, 3, 'first shuffle cycle plays every item once');
        check(seq.every((id, i) => i === 0 || id !== seq[i - 1]), 'shuffle does not repeat the same item twice in a row');
        eq(new Set(seq).size, 3, 'shuffle keeps all three items in rotation');
        const st = JSON.parse(fs.readFileSync(path.join(shufDir, 'state.json'), 'utf8'));
        eq(st.saver.shuffle, true, 'shuffle persisted');
        eq(st.saver.items[0].intervalSec, 30, 'per-item interval persisted');
        eq(st.saver.items[0].fit, 'fit', 'per-item fit persisted');
        from = shufHost.log.length;
        shufHost.sendToPlugin({ type: 'stopScreensaver' });
        await shufHost.waitForStatus((s) => s.phase === 'ready' && s.screensaver.active === false, 'shuffle final stop', from, 12000);
        eq(shufHost.piRoutingErrors.length, 0, 'no PI routing errors in shuffle host');
        shufHost.closePi('pi-shuffle');
      } finally {
        await stopChild(shufChild);
        await shufHost.stop();
      }
    });

    await step('Scene recovery after a force-close on the screensaver scene', async () => {
      // 1. A real takeover writes a marker; a force-closed app restarts on the saver scene and must restore the user scene.
      const recDir = path.join(tmpRoot, 'recoveryData');
      fs.mkdirSync(path.join(recDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(recDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(recDir, 'media', `${pngItemId}.png`), pngFixture);
      const recState = {
        version: 7, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: false, shuffle: false, idleMinutes: 2,
          screenOffMinutes: 15, fadeMs: 0, wakeFadeMs: 0,
          items: [
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
          ],
        },
      };
      fs.writeFileSync(path.join(recDir, 'state.json'), JSON.stringify(recState));
      const keyCtx = 'rec-key-2-1';
      const recHost1 = new MockHost();
      await recHost1.start();
      let recChild1 = null;
      let savedUserAppearance = null;
      try {
        const startFrom = recHost1.log.length;
        recChild1 = spawnPlugin({ pluginDir, dataDir: recDir, tmpRoot, host: recHost1, saverMs: 5000, recoveryMs: 100, takeoverMs: 1200, idleMs: 3600000 });
        await recHost1.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'recovery register', startFrom, 8000);
        await recHost1.waitFor((m) => m.event === 'getGlobalSettings', 'recovery getGlobal', startFrom, 3000);
        recHost1.sendGlobalSettings(recState);
        const piFrom = recHost1.log.length;
        recHost1.openPi('pi-recovery-1');
        recHost1.sendToPlugin({ type: 'getStatus' });
        await recHost1.waitForStatus((s) => s.phase === 'ready' && s.screensaver.items.length === 1, 'recovery host ready', piFrom, 30000);
        recHost1.userPage = 1;
        let from = recHost1.log.length;
        sendUserKeyAppear(recHost1, keyCtx, 2, 1);
        savedUserAppearance = recHost1.userAppearances.get(keyCtx);
        await recHost1.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 1, 'recovery one key', from, 10000);
        from = recHost1.log.length;
        recHost1.sendToPlugin({ type: 'startScreensaver' });
        await recHost1.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'active' && s.coverage.used === 15,
          'recovery takeover active', from, 15000
        );
        await waitUntil(() => findFullFrameBatch(recHost1, from, 'saverdeck'), 8000, 'recovery saver tiles');
        const markerPath = path.join(recDir, 'recovery.json');
        check(fs.existsSync(markerPath), 'takeover writes the scene recovery marker');
        const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
        check(Array.isArray(marker.contexts) && marker.contexts.includes('saverdeck-key-0-0') && marker.contexts.length === 15,
          'marker stores the 15 screensaver key contexts');
        check(Array.isArray(marker.oldContexts) && marker.oldContexts.includes(keyCtx), 'marker stores the user key contexts');
        check(Array.isArray(marker.devices) && marker.devices.includes('CN001V3Device'), 'marker stores the deck device');
        eq(JSON.parse(fs.readFileSync(path.join(recDir, 'state.json'), 'utf8')).saver.running, true, 'saver running is saved before the force-close');
        await killChildHard(recChild1);
        recChild1 = null;
        eq(recHost1.activeProfileTag, 'saverdeck', 'host stays on the screensaver scene after the force-close');
        const runningState = JSON.parse(fs.readFileSync(path.join(recDir, 'state.json'), 'utf8'));
        await recHost1.stop();

        const recHost2 = new MockHost();
        recHost2.userPage = 1;
        recHost2.savedState = { profile: 'user-scene', page: 1 };
        if (savedUserAppearance) recHost2.userAppearances.set(keyCtx, savedUserAppearance);
        await recHost2.start();
        let recChild2 = null;
        try {
          const start2 = recHost2.log.length;
          recChild2 = spawnPlugin({ pluginDir, dataDir: recDir, tmpRoot, host: recHost2, saverMs: 5000, recoveryMs: 100, takeoverMs: 1200, idleMs: 3600000 });
          await recHost2.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'recovery2 register', start2, 8000);
          await recHost2.waitFor((m) => m.event === 'getGlobalSettings', 'recovery2 getGlobal', start2, 3000);
          recHost2.sendGlobalSettings(runningState);
          recHost2.openPi('pi-recovery-2');
          primeSaverScene(recHost2);
          const restoreReq = await recHost2.waitFor(
            (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '',
            'startup recovery restore request', start2, 5000
          );
          eq(restoreReq.device, 'CN001V3Device', 'startup recovery restores the deck device');
          const recoveryPaint = recHost2.log.slice(start2, restoreReq._index).filter(
            (m) => m.event === 'setImage' && typeof m.context === 'string' && m.context.startsWith('saverdeck-key-'));
          eq(recoveryPaint.length, 0, 'screensaver profile keys get no plugin icon or placeholder during startup recovery');
          await waitUntil(() => recHost2.restoredState && recHost2.restoredState.profile === 'user-scene' && recHost2.restoredState.page === 1,
            3000, 'host restored the saved user scene');
          await waitUntil(() => recHost2.sentLog.some((m) => m.event === 'willAppear' && m.context === keyCtx), 5000, 'user key returns after startup recovery');
          const status2 = await recHost2.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'active' && s.coverage.used === 15,
            'saver resumes after recovery', start2, 20000
          );
          eq(status2.sceneRecovery, '', 'scene recovery finished');
          eq(recHost2.log.slice(start2).filter((m) => isIconImage(m) && typeof m.context === 'string' &&
            m.context.startsWith('saverdeck-key-')).length, 0,
            'screensaver profile keys never get the plugin icon during recovery or the resumed saver');
          const switches = recHost2.log.slice(start2).filter((m) => m.event === 'switchToProfile');
          check(switches.filter((m) => m.payload && m.payload.profile === '').length >= 1, 'startup scene recovery requested a restore');
          check(switches.some((m) => m.payload && m.payload.profile === 'GIF Deck Screensaver'), 'saver resumes takeover after recovery');
          const pressFrom = recHost2.log.length;
          recHost2.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-3-2', payload: {} });
          await recHost2.waitForStatus((s) => s.screensaver.active === true && s.screensaver.pressCount === 1, 'recovery saver first click', pressFrom, 3000);
          await sleep(150);
          const pressFrom2 = recHost2.log.length;
          recHost2.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-1-0', payload: {} });
          await recHost2.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === false && s.coverage.used === 1,
            'recovery saver stopped', pressFrom2, 20000
          );
          check(!fs.existsSync(markerPath), 'scene recovery marker is cleared after the restored scene returns');
          eq(recHost2.piRoutingErrors.length, 0, 'no PI routing errors in recovery host');
          recHost2.closePi('pi-recovery-2');
        } finally {
          await stopChild(recChild2);
          await recHost2.stop();
        }
      } finally {
        await stopChild(recChild1);
        try { await recHost1.stop(); } catch (_) { /* ignore */ }
      }

      // 2. A stale marker next to a user scene is cleared without a profile switch.
      const staleDir = path.join(tmpRoot, 'recoveryStale');
      fs.mkdirSync(path.join(staleDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(staleDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(staleDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(staleDir, 'state.json'), JSON.stringify({ ...recState, version: 7, saver: { ...recState.saver, items: recState.saver.items } }));
      fs.writeFileSync(path.join(staleDir, 'recovery.json'), JSON.stringify({
        version: 1, at: Date.now(), devices: ['CN001V3Device'],
        contexts: saverSceneContexts('saverdeck'), oldContexts: ['stale-key-2-1'],
      }));
      const staleHost = new MockHost();
      await staleHost.start();
      let staleChild = null;
      try {
        const startFrom = staleHost.log.length;
        staleChild = spawnPlugin({ pluginDir, dataDir: staleDir, tmpRoot, host: staleHost, saverMs: 5000, recoveryMs: 100, idleMs: 3600000 });
        await staleHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'stale register', startFrom, 8000);
        await staleHost.waitFor((m) => m.event === 'getGlobalSettings', 'stale getGlobal', startFrom, 3000);
        staleHost.sendGlobalSettings(recState);
        const piFrom = staleHost.log.length;
        staleHost.openPi('pi-stale');
        sendUserKeyAppear(staleHost, 'stale-key-2-1', 2, 1);
        const status = await staleHost.waitForStatus(
          (s) => s.phase === 'ready' && s.sceneRecovery === '' && s.coverage.used === 1,
          'stale marker cleared', piFrom, 15000
        );
        eq(status.screensaver.active, false, 'stale recovery does not start the saver');
        eq(staleHost.log.slice(startFrom).filter((m) => m.event === 'switchToProfile').length, 0, 'stale recovery sends no profile switch');
        check(!fs.existsSync(path.join(staleDir, 'recovery.json')), 'stale recovery marker is removed');
        staleHost.closePi('pi-stale');
      } finally {
        await stopChild(staleChild);
        await staleHost.stop();
      }

      // 3. If the host ignores every restore, recovery fails safely: marker kept, no takeover loop, clear panel status.
      const failDir = path.join(tmpRoot, 'recoveryFail');
      fs.mkdirSync(path.join(failDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(failDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(failDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(failDir, 'state.json'), JSON.stringify(recState));
      fs.writeFileSync(path.join(failDir, 'recovery.json'), JSON.stringify({
        version: 1, at: Date.now(), devices: ['CN001V3Device'],
        contexts: saverSceneContexts('saverdeck'), oldContexts: ['fail-key-2-1'],
      }));
      const failHost = new MockHost();
      failHost.ignoreRestoreCount = 999;
      await failHost.start();
      let failChild = null;
      try {
        const startFrom = failHost.log.length;
        failChild = spawnPlugin({ pluginDir, dataDir: failDir, tmpRoot, host: failHost, saverMs: 5000, recoveryMs: 80, takeoverMs: 800, idleMs: 3600000 });
        await failHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'fail register', startFrom, 8000);
        await failHost.waitFor((m) => m.event === 'getGlobalSettings', 'fail getGlobal', startFrom, 3000);
        failHost.sendGlobalSettings(recState);
        const piFrom = failHost.log.length;
        failHost.openPi('pi-fail');
        primeSaverScene(failHost);
        let status = await failHost.waitForStatus(
          (s) => s.phase === 'ready' && s.sceneRecovery === 'failed' && s.coverage.used === 15,
          'scene recovery failed status', piFrom, 8000
        );
        eq(status.screensaver.active, false, 'failed recovery does not start the saver');
        const restoreReqs = failHost.log.slice(startFrom).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '');
        eq(restoreReqs.length, 3, 'scene recovery retries three times');
        eq(failHost.log.slice(startFrom).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver').length, 0,
          'failed recovery does not switch back into the saver scene');
        await sleep(600);
        eq(failHost.log.slice(startFrom).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === 'GIF Deck Screensaver').length, 0,
          'failed recovery never starts a takeover loop');
        check(fs.existsSync(path.join(failDir, 'recovery.json')), 'failed recovery keeps the marker for the next start');
        check(failHost.log.slice(startFrom).some((m) => m.event === 'setImage' && m.context && m.context.startsWith('saverdeck-key-')),
          'main GIF paints on the visible keys after recovery fails');
        failHost.closePi('pi-fail');
      } finally {
        await stopChild(failChild);
        await failHost.stop();
      }

      // 4. If no keys arrive after startup, the marker is kept and scene changes are skipped until user keys prove the scene.
      const noKeyDir = path.join(tmpRoot, 'recoveryNoKeys');
      fs.mkdirSync(path.join(noKeyDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(noKeyDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(noKeyDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(noKeyDir, 'state.json'), JSON.stringify(recState));
      const noKeyMarker = path.join(noKeyDir, 'recovery.json');
      fs.writeFileSync(noKeyMarker, JSON.stringify({
        version: 1, at: Date.now(), devices: ['CN001V3Device'],
        contexts: saverSceneContexts('saverdeck'), oldContexts: ['nokey-key-2-1'],
      }));
      const noKeyHost = new MockHost();
      await noKeyHost.start();
      let noKeyChild = null;
      try {
        const startFrom = noKeyHost.log.length;
        noKeyChild = spawnPlugin({ pluginDir, dataDir: noKeyDir, tmpRoot, host: noKeyHost, saverMs: 5000, recoveryMs: 80, takeoverMs: 800, idleMs: 3600000 });
        await noKeyHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'nokey register', startFrom, 8000);
        await noKeyHost.waitFor((m) => m.event === 'getGlobalSettings', 'nokey getGlobal', startFrom, 3000);
        noKeyHost.sendGlobalSettings(recState);
        const piFrom = noKeyHost.log.length;
        noKeyHost.openPi('pi-nokey');
        let status = await noKeyHost.waitForStatus(
          (s) => s.phase === 'ready' && s.sceneRecovery === 'failed',
          'startup without keys keeps the marker', piFrom, 5000
        );
        check(fs.existsSync(noKeyMarker), 'startup timeout without keys keeps the recovery marker');
        eq(noKeyHost.log.slice(startFrom).filter((m) => m.event === 'switchToProfile').length, 0, 'startup without keys sends no scene switch');
        const from = noKeyHost.log.length;
        sendUserKeyAppear(noKeyHost, 'nokey-key-2-1', 2, 1);
        status = await noKeyHost.waitForStatus(
          (s) => s.phase === 'ready' && s.sceneRecovery === '' && s.coverage.used === 1,
          'late user key clears the marker', from, 10000
        );
        check(!fs.existsSync(noKeyMarker), 'a user scene key clears the stale recovery marker');
        noKeyHost.closePi('pi-nokey');
      } finally {
        await stopChild(noKeyChild);
        await noKeyHost.stop();
      }

      // 5. A switch applied after the 1.5 s timeout still writes a fresh marker, so a force-close on that scene recovers.
      const lateRecDir = path.join(tmpRoot, 'recoveryLateSwitch');
      fs.mkdirSync(path.join(lateRecDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(lateRecDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(lateRecDir, 'media', `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(lateRecDir, 'state.json'), JSON.stringify(recState));
      const lateKeyCtx = 'late-rec-key-2-1';
      const lateHost1 = new MockHost();
      lateHost1.switchDelayMs = 450;
      await lateHost1.start();
      let lateChild1 = null;
      try {
        const startFrom = lateHost1.log.length;
        lateChild1 = spawnPlugin({ pluginDir, dataDir: lateRecDir, tmpRoot, host: lateHost1, saverMs: 5000, recoveryMs: 80, takeoverMs: 120, idleMs: 3600000 });
        await lateHost1.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'late recovery register', startFrom, 8000);
        await lateHost1.waitFor((m) => m.event === 'getGlobalSettings', 'late recovery getGlobal', startFrom, 3000);
        lateHost1.sendGlobalSettings(recState);
        const piFrom = lateHost1.log.length;
        lateHost1.openPi('pi-late-rec-1');
        let from = lateHost1.log.length;
        sendUserKeyAppear(lateHost1, lateKeyCtx, 2, 1);
        const lateUserAppearance = lateHost1.userAppearances.get(lateKeyCtx);
        await lateHost1.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 1, 'late recovery one key', from, 10000);
        from = lateHost1.log.length;
        lateHost1.sendToPlugin({ type: 'startScreensaver' });
        await lateHost1.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'unavailable' && s.coverage.used === 1,
          'late recovery timeout first', from, 5000
        );
        await lateHost1.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'active' && s.coverage.used === 15,
          'late recovery switch applied', from, 5000
        );
        await waitUntil(() => findFullFrameBatch(lateHost1, from, 'saverdeck'), 8000, 'late recovery tiles');
        const lateMarkerPath = path.join(lateRecDir, 'recovery.json');
        check(fs.existsSync(lateMarkerPath), 'late switch writes a new recovery marker after the timeout');
        const lateMarker = JSON.parse(fs.readFileSync(lateMarkerPath, 'utf8'));
        eq(lateMarker.contexts.length, 15, 'late switch marker stores all 15 screensaver key contexts');
        check(lateMarker.contexts.includes('saverdeck-key-0-0'), 'late switch marker stores the screensaver key contexts');
        check(lateMarker.oldContexts.includes(lateKeyCtx), 'late switch marker stores the user key context');
        await killChildHard(lateChild1);
        lateChild1 = null;
        const lateRunning = JSON.parse(fs.readFileSync(path.join(lateRecDir, 'state.json'), 'utf8'));
        eq(lateRunning.saver.running, true, 'late switch saved the running saver');
        await lateHost1.stop();

        const lateHost2 = new MockHost();
        lateHost2.userPage = 1;
        lateHost2.savedState = { profile: 'user-scene', page: 1 };
        lateHost2.userAppearances.set(lateKeyCtx, lateUserAppearance);
        await lateHost2.start();
        let lateChild2 = null;
        try {
          const start2 = lateHost2.log.length;
          lateChild2 = spawnPlugin({ pluginDir, dataDir: lateRecDir, tmpRoot, host: lateHost2, saverMs: 5000, recoveryMs: 80, takeoverMs: 120, idleMs: 3600000 });
          await lateHost2.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'late recovery2 register', start2, 8000);
          await lateHost2.waitFor((m) => m.event === 'getGlobalSettings', 'late recovery2 getGlobal', start2, 3000);
          lateHost2.sendGlobalSettings(lateRunning);
          lateHost2.openPi('pi-late-rec-2');
          primeSaverScene(lateHost2);
          const req = await lateHost2.waitFor(
            (m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '',
            'late recovery startup restore', start2, 5000
          );
          eq(req.device, 'CN001V3Device', 'late switch recovery restores the deck device');
          await waitUntil(() => lateHost2.restoredState && lateHost2.restoredState.profile === 'user-scene', 3000, 'late switch recovery restored the user scene');
          await waitUntil(() => lateHost2.sentLog.some((m) => m.event === 'willAppear' && m.context === lateKeyCtx), 5000, 'late switch user key returns');
          const status2 = await lateHost2.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'active' && s.coverage.used === 15,
            'late switch saver resumes after recovery', start2, 20000
          );
          eq(status2.sceneRecovery, '', 'late switch scene recovery finished');
          const pressFrom = lateHost2.log.length;
          lateHost2.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-3-2', payload: {} });
          await lateHost2.waitForStatus((s) => s.screensaver.active === true && s.screensaver.pressCount === 1, 'late recovery first click', pressFrom, 3000);
          await sleep(150);
          const pressFrom2 = lateHost2.log.length;
          lateHost2.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-1-0', payload: {} });
          await lateHost2.waitForStatus(
            (s) => s.phase === 'ready' && s.screensaver.active === false && s.coverage.used === 1,
            'late recovery saver stopped', pressFrom2, 20000
          );
          check(!fs.existsSync(lateMarkerPath), 'late switch recovery marker clears after stop');
          lateHost2.closePi('pi-late-rec-2');
        } finally {
          await stopChild(lateChild2);
          await lateHost2.stop();
        }
      } finally {
        await stopChild(lateChild1);
        try { await lateHost1.stop(); } catch (_) { /* ignore */ }
      }
    });

    await step('Playlist backup export, restore and bad-backup rejection', async () => {
      const bakDir = path.join(tmpRoot, 'backupData');
      const bakMedia = path.join(bakDir, 'media');
      const bakGifs = path.join(bakDir, 'gifs');
      fs.mkdirSync(bakMedia, { recursive: true });
      fs.mkdirSync(bakGifs, { recursive: true });
      fs.writeFileSync(path.join(bakGifs, `${gifItemId}.gif`), uploadGif);
      fs.writeFileSync(path.join(bakMedia, `${gifItemId}.gif`), uploadGif);
      fs.writeFileSync(path.join(bakMedia, `${pngItemId}.png`), pngFixture);
      fs.writeFileSync(path.join(bakMedia, `${jpgItemId}.jpg`), jpgFixture);
      const bakState = {
        version: 7, gifId: gifItemId, gifName: 'Main Keep.gif', gifSize: uploadGif.length,
        options: { fit: 'fill', gaps: true, speed: 1.5 },
        saver: {
          running: false, intervalSec: 120, autoStart: false, shuffle: true, idleMinutes: 4,
          screenOffMinutes: 45, fadeMs: 1000, wakeFadeMs: 250,
          items: [
            { id: gifItemId, name: 'Loop Animation.gif', kind: 'gif', format: 'gif', size: uploadGif.length, width: 200, height: 112, frames: 12, durationMs: 1200, intervalSec: 120, fit: 'fit' },
            { id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 },
            { id: jpgItemId, name: 'Warm Photo.jpg', kind: 'image', format: 'jpeg', size: jpgFixture.length, width: 80, height: 60, frames: 1, durationMs: 0, intervalSec: 30, fit: 'fill' },
          ],
        },
      };
      fs.writeFileSync(path.join(bakDir, 'state.json'), JSON.stringify(bakState));
      const bakHost = new MockHost();
      await bakHost.start();
      let bakChild = null;
      const statusOn = async (h) => {
        const from = h.log.length;
        h.sendToPlugin({ type: 'getStatus' });
        const msg = await h.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'status',
          'backup host status', from, 5000
        );
        return msg.payload;
      };
      const importBackup = async (h, data, name, label, chunkSize) => {
        const transferId = 'imp' + Math.random().toString(36).slice(2, 10);
        const stepSize = chunkSize || 20000;
        let from = h.log.length;
        h.sendToPlugin({ type: 'backupImportStart', transferId, name, size: data.length });
        await h.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'backupImportReady' && m.payload.transferId === transferId,
          label + ' backupImportReady', from, 5000
        );
        for (let off = 0; off < data.length; off += stepSize) {
          const end = Math.min(off + stepSize, data.length);
          from = h.log.length;
          h.sendToPlugin({ type: 'backupImportChunk', transferId, data: data.subarray(off, end).toString('base64') });
          await h.waitFor(
            (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'backupImportAck' &&
              m.payload.transferId === transferId && m.payload.received === end,
            label + ' backupImportAck', from, 5000
          );
        }
        from = h.log.length;
        h.sendToPlugin({ type: 'backupImportEnd', transferId });
        const doneMsg = await h.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'backupImportDone' && m.payload.transferId === transferId,
          label + ' backupImportDone', from, 30000
        );
        return doneMsg.payload;
      };
      const buildBackup = (header, parts) => {
        const headerJson = Buffer.from(JSON.stringify(header), 'utf8');
        const prefix = Buffer.alloc(12);
        Buffer.from('GFDBKUP1', 'ascii').copy(prefix, 0);
        prefix.writeUInt32BE(headerJson.length, 8);
        return Buffer.concat([prefix, headerJson, ...parts]);
      };
      try {
        const startFrom = bakHost.log.length;
        bakChild = spawnPlugin({ pluginDir, dataDir: bakDir, tmpRoot, host: bakHost, saverMs: 5000, idleMs: 3600000, backupChunk: 4096 });
        await bakHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'backup register', startFrom, 8000);
        await bakHost.waitFor((m) => m.event === 'getGlobalSettings', 'backup getGlobal', startFrom, 3000);
        bakHost.sendGlobalSettings(bakState);
        const piFrom = bakHost.log.length;
        bakHost.openPi('pi-backup');
        bakHost.sendToPlugin({ type: 'getStatus' });
        await bakHost.waitForStatus((s) => s.phase === 'ready' && s.screensaver.items.length === 3 && s.gif && s.gif.name === 'Main Keep.gif', 'backup host ready', piFrom, 30000);
        const infoBak = new Set();
        let from = bakHost.log.length;
        appearRun(bakHost, 'bakdeck', infoBak);
        let status = await bakHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 15, 'backup 15 keys', from, 15000);
        eq(status.backupBusy, false, 'no backup job at start');

        // Export the playlist and settings.
        from = bakHost.log.length;
        bakHost.sendToPlugin({ type: 'backupExportStart', transferId: 'exp-main' });
        const ready = await bakHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'backupReady' && m.payload.transferId === 'exp-main',
          'main backupReady', from, 5000
        );
        check(/\.gifdeck-backup$/.test(ready.payload.name), 'backup file name uses the .gifdeck-backup extension');
        check(ready.payload.itemCount === 3, 'backup ready reports 3 items');
        status = await statusOn(bakHost);
        eq(status.backupBusy, true, 'status reports an active backup');
        eq(status.backup && status.backup.kind, 'export', 'status reports the export kind');
        let mutFrom = bakHost.log.length;
        bakHost.sendToPlugin({ type: 'uploadStart', uploadId: 'during-backup', name: 'Blocked.png', size: pngFixture.length, target: 'playlist' });
        let mErr = await bakHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
          'upload blocked during backup', mutFrom, 3000
        );
        check(/backup to finish first/i.test(mErr.payload.message), 'upload is blocked while a backup runs');
        mutFrom = bakHost.log.length;
        bakHost.sendToPlugin({ type: 'setSaverOptions', shuffle: false });
        mErr = await bakHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
          'options blocked during backup', mutFrom, 3000
        );
        check(/backup to finish first/i.test(mErr.payload.message), 'saver options are blocked while a backup runs');
        const chunks = [];
        let sent = 0;
        let pulls = 0;
        while (sent < ready.payload.size) {
          mutFrom = bakHost.log.length;
          bakHost.sendToPlugin({ type: 'backupExportPull', transferId: 'exp-main' });
          const chunkMsg = await bakHost.waitFor(
            (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'backupChunk' && m.payload.transferId === 'exp-main',
            'main backupChunk', mutFrom, 5000
          );
          chunks.push(Buffer.from(chunkMsg.payload.data, 'base64'));
          sent = chunkMsg.payload.sent;
          pulls += 1;
          if (chunkMsg.payload.done) break;
          if (pulls > 5000) throw new Error('Too many backup chunks');
        }
        const backupBuf = Buffer.concat(chunks);
        eq(sent, ready.payload.size, 'export reaches the reported backup size');
        eq(backupBuf.length, ready.payload.size, 'exported bytes match the reported size');
        check(pulls >= 2, 'export streams the backup in several chunks');
        check(backupBuf.subarray(0, 8).equals(Buffer.from('GFDBKUP1', 'ascii')), 'backup starts with the magic header');
        const headerLen = backupBuf.readUInt32BE(8);
        const header = JSON.parse(backupBuf.subarray(12, 12 + headerLen).toString('utf8'));
        eq(header.format, 'gifdeck-backup', 'backup header format');
        eq(header.version, 1, 'backup header version');
        eq(header.appVersion, '1.8.0', 'backup header app version');
        eq(header.items.length, 3, 'backup header item count');
        eq(header.items[0].name, 'Loop Animation.gif', 'backup header keeps names');
        eq(header.items[0].intervalSec, 120, 'backup header keeps per-item time');
        eq(header.items[0].fit, 'fit', 'backup header keeps per-item fit');
        eq(header.items[2].intervalSec, 30, 'backup header keeps the second override');
        eq(header.saver.intervalSec, 120, 'backup header keeps the global interval');
        eq(header.saver.autoStart, false, 'backup header keeps auto-start');
        eq(header.saver.shuffle, true, 'backup header keeps shuffle');
        eq(header.saver.idleMinutes, 4, 'backup header keeps idle minutes');
        eq(header.saver.screenOffMinutes, 45, 'backup header keeps screen-off minutes');
        eq(header.saver.fadeMs, 1000, 'backup header keeps fade');
        eq(header.saver.wakeFadeMs, 250, 'backup header keeps wake fade');
        check(!('running' in header.saver), 'backup does not include the running flag');
        check(!('gifId' in header) && !('options' in header), 'backup does not include the main GIF or playback options');
        let dataOff = 12 + headerLen;
        const mediaById = {};
        for (const it of header.items) {
          mediaById[it.id] = backupBuf.subarray(dataOff, dataOff + it.size);
          dataOff += it.size;
        }
        eq(dataOff, backupBuf.length, 'backup media fills the file exactly');
        check(mediaById[gifItemId].equals(uploadGif), 'backup holds the GIF bytes');
        check(mediaById[pngItemId].equals(pngFixture), 'backup holds the PNG bytes');
        check(mediaById[jpgItemId].equals(jpgFixture), 'backup holds the JPG bytes');
        status = await statusOn(bakHost);
        eq(status.backupBusy, false, 'backup job clears after the last chunk');

        // Change the main GIF and playlist settings, then add an extra item.
        const extraPng = makeStillPngVariant();
        const extraId = shaId(extraPng);
        const extraDone = (await uploadViaPI(extraPng, 'Extra Pattern.png', 'playlist', bakHost)).payload;
        eq(extraDone.ok, true, 'extra item added before restore');
        for (const opts of [
          { type: 'setSaverOptions', intervalSec: 30 },
          { type: 'setSaverOptions', autoStart: true },
          { type: 'setSaverOptions', shuffle: false },
          { type: 'setSaverOptions', screenOffMinutes: 15 },
          { type: 'setSaverOptions', fadeMs: 500 },
          { type: 'setSaverOptions', wakeFadeMs: 0 },
          { type: 'setSaverOptions', idleMinutes: 2 },
          { type: 'setOptions', options: { fit: 'fit', gaps: false, speed: 1 } },
        ]) {
          from = bakHost.log.length;
          bakHost.sendToPlugin(opts);
          await sleep(30);
        }
        from = bakHost.log.length;
        bakHost.sendToPlugin({ type: 'getStatus' });
        status = await bakHost.waitForStatus((s) => s.phase === 'ready' && s.screensaver.items.length === 4 && s.options.fit === 'fit' && s.screensaver.shuffle === false, 'backup modified state', from, 10000);
        // Start the saver to confirm restore stops it.
        from = bakHost.log.length;
        bakHost.sendToPlugin({ type: 'startScreensaver' });
        await bakHost.waitForStatus((s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.items.length === 4, 'saver before restore', from, 12000);

        // Restore the backup while the saver runs.
        const restored = await importBackup(bakHost, backupBuf, ready.payload.name, 'restore', 20000);
        eq(restored.ok, true, 'valid backup restores');
        eq(restored.itemCount, 3, 'restore reports 3 playlist items');
        status = await bakHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.screensaver.items.length === 3 && s.gif && s.gif.name === 'Main Keep.gif',
          'restored status', from, 30000
        );
        eq(status.screensaver.running, false, 'restore stops the saver');
        eq(status.screensaver.items.map((i) => i.id).join(','), [gifItemId, pngItemId, jpgItemId].join(','), 'restore replaces the playlist in order');
        eq(status.screensaver.items[0].intervalSec, 120, 'restore keeps the GIF per-item time');
        eq(status.screensaver.items[0].fit, 'fit', 'restore keeps the GIF per-item fit');
        eq(status.screensaver.items[2].intervalSec, 30, 'restore keeps the JPG per-item time');
        eq(status.screensaver.items[2].fit, 'fill', 'restore keeps the JPG per-item fit');
        eq(status.screensaver.intervalSec, 120, 'restore brings back the global interval');
        eq(status.screensaver.autoStart, false, 'restore brings back auto-start');
        eq(status.screensaver.shuffle, true, 'restore brings back shuffle');
        eq(status.screensaver.idleMinutes, 4, 'restore brings back idle minutes');
        eq(status.screensaver.screenOffMinutes, 45, 'restore brings back screen-off minutes');
        eq(status.screensaver.fadeMs, 1000, 'restore brings back fade');
        eq(status.screensaver.wakeFadeMs, 250, 'restore brings back wake fade');
        eq(status.gif.name, 'Main Keep.gif', 'restore keeps the main GIF');
        eq(status.options.fit, 'fit', 'restore keeps the main playback fit');
        eq(status.options.gaps, false, 'restore keeps the main playback gaps');
        eq(status.options.speed, 1, 'restore keeps the main playback speed');
        eq(fs.readdirSync(bakDir).filter((n) => n.startsWith('backup-import-')).length, 0, 'restore removes its temporary files');
        check(!fs.existsSync(path.join(bakMedia, `${extraId}.png`)), 'restore prunes the old extra playlist file');
        check(fs.readFileSync(path.join(bakMedia, `${gifItemId}.gif`)).equals(uploadGif), 'restored GIF bytes match');
        check(fs.readFileSync(path.join(bakMedia, `${pngItemId}.png`)).equals(pngFixture), 'restored PNG bytes match');
        check(fs.readFileSync(path.join(bakMedia, `${jpgItemId}.jpg`)).equals(jpgFixture), 'restored JPG bytes match');
        const diskAfter = JSON.parse(fs.readFileSync(path.join(bakDir, 'state.json'), 'utf8'));
        eq(diskAfter.version, 7, 'restored disk state is version 7');
        eq(diskAfter.saver.shuffle, true, 'restored disk state keeps shuffle');
        eq(diskAfter.gifName, 'Main Keep.gif', 'restored disk state keeps the main GIF');

        // Bad backups are rejected and leave the restored playlist and main GIF alone.
        const badHeaderBase = {
          format: 'gifdeck-backup', version: 1, createdAt: new Date().toISOString(), appVersion: '1.8.0',
          saver: { intervalSec: 60, autoStart: true, shuffle: false, idleMinutes: 2, screenOffMinutes: 15, fadeMs: 500, wakeFadeMs: 0 },
          items: [{ name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 }],
        };
        const newer = buildBackup({ ...badHeaderBase, version: 99 }, [pngFixture]);
        let bad = await importBackup(bakHost, newer, 'Newer.gifdeck-backup', 'newer backup');
        eq(bad.ok, false, 'newer backup version is rejected');
        check(/newer GIF Deck version/i.test(bad.message || ''), 'newer backup error explains the version');
        bad = await importBackup(bakHost, backupBuf.subarray(0, backupBuf.length - 10), 'Cut.gifdeck-backup', 'cut backup');
        eq(bad.ok, false, 'cut-off backup is rejected');
        check(/cut off|damaged/i.test(bad.message || ''), 'cut-off backup error explains the problem');
        bad = await importBackup(bakHost, Buffer.concat([backupBuf, Buffer.from([0])]), 'Extra.gifdeck-backup', 'extra data backup');
        eq(bad.ok, false, 'extra trailing data is rejected');
        check(/extra data/i.test(bad.message || ''), 'extra data error explains the problem');
        const notMagic = Buffer.concat([Buffer.from('NOTMAGIC', 'ascii'), Buffer.alloc(12)]);
        bad = await importBackup(bakHost, notMagic, 'Not.gifdeck-backup', 'not a backup');
        eq(bad.ok, false, 'file without the magic header is rejected');
        check(/not a GIF Deck backup/i.test(bad.message || ''), 'bad magic error explains the file type');
        const badMedia = buildBackup({ ...badHeaderBase, items: [{ name: 'Bad.png', kind: 'image', format: 'png', size: 4, width: 1, height: 1, frames: 1, durationMs: 0 }] }, [Buffer.from('abcd')]);
        bad = await importBackup(bakHost, badMedia, 'BadMedia.gifdeck-backup', 'bad media backup');
        eq(bad.ok, false, 'invalid media item is rejected');
        check(/valid GIF, PNG, or JPEG/i.test(bad.message || ''), 'bad media error explains the item');
        const dupPng = Buffer.from(pngFixture);
        const dupItems = [
          { name: 'One.png', kind: 'image', format: 'png', size: dupPng.length, width: 96, height: 64, frames: 1, durationMs: 0 },
          { name: 'Two.png', kind: 'image', format: 'png', size: dupPng.length, width: 96, height: 64, frames: 1, durationMs: 0 },
        ];
        bad = await importBackup(bakHost, buildBackup({ ...badHeaderBase, items: dupItems }, [dupPng, dupPng]), 'Dup.gifdeck-backup', 'duplicate backup');
        eq(bad.ok, false, 'duplicate media in a backup is rejected');
        check(/same file more than once/i.test(bad.message || ''), 'duplicate error explains the problem');
        from = bakHost.log.length;
        bakHost.sendToPlugin({ type: 'backupImportStart', transferId: 'too-big-bak', name: 'Huge.gifdeck-backup', size: 300 * 1024 * 1024 });
        mErr = await bakHost.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'error',
          'oversize backup import error', from, 3000
        );
        check(/256 MB/.test(mErr.payload.message), 'oversize backup error mentions 256 MB');
        from = bakHost.log.length;
        bakHost.sendToPlugin({ type: 'getStatus' });
        status = await bakHost.waitForStatus((s) => s.backupBusy === false, 'status after bad backups', from, 5000);
        eq(status.screensaver.items.length, 3, 'bad backups leave the restored playlist');
        eq(status.screensaver.items[0].id, gifItemId, 'bad backups leave playlist order');
        eq(status.gif.name, 'Main Keep.gif', 'bad backups leave the main GIF');
        eq(fs.readdirSync(bakDir).filter((n) => n.startsWith('backup-import-')).length, 0, 'bad backups leave no temporary files');
        eq(bakHost.piRoutingErrors.length, 0, 'no PI routing errors in backup host');
        bakHost.closePi('pi-backup');
      } finally {
        await stopChild(bakChild);
        await bakHost.stop();
      }
    });

    await step('Late profile switch and lost restore: retries bring the user profile back', async () => {
      const lateDir = path.join(tmpRoot, 'lateData');
      fs.mkdirSync(path.join(lateDir, 'media'), { recursive: true });
      fs.mkdirSync(path.join(lateDir, 'gifs'), { recursive: true });
      fs.writeFileSync(path.join(lateDir, 'media', `${pngItemId}.png`), pngFixture);
      const lateState = {
        version: 3, gifId: '', gifName: 'Demo animation', gifSize: 0,
        options: { fit: 'fill', gaps: true, speed: 1 },
        saver: {
          running: false, intervalSec: 60, autoStart: true, idleMinutes: 2,
          items: [{ id: pngItemId, name: 'Blue Pattern.png', kind: 'image', format: 'png', size: pngFixture.length, width: 96, height: 64, frames: 1, durationMs: 0 }],
        },
      };
      fs.writeFileSync(path.join(lateDir, 'state.json'), JSON.stringify(lateState));
      const lateHost = new MockHost();
      lateHost.switchDelayMs = 1500;
      lateHost.ignoreRestoreCount = 1;
      await lateHost.start();
      let lateChild = null;
      try {
        const startFrom = lateHost.log.length;
        lateChild = spawnPlugin({ pluginDir, dataDir: lateDir, tmpRoot, host: lateHost, saverMs: 5000, idleMs: 3600000, takeoverMs: 1200 });
        await lateHost.waitFor((m) => m.event === 'registerPlugin' && m.uuid === PLUGIN_UUID, 'registerPlugin late host', startFrom, 8000);
        await lateHost.waitFor((m) => m.event === 'getGlobalSettings', 'getGlobalSettings late host', startFrom, 3000);
        lateHost.sendGlobalSettings(lateState);
        const piFrom = lateHost.log.length;
        lateHost.openPi('pi-late-1');
        lateHost.sendToPlugin({ type: 'getStatus' });
        await lateHost.waitForStatus((s) => s.phase === 'ready' && s.coverage.used === 0, 'late host ready', piFrom, 30000);
        const keyCtx = 'late-key-2-1';
        let from = lateHost.log.length;
        sendUserKeyAppear(lateHost, keyCtx, 2, 1);
        await lateHost.waitForStatus(
          (s) => s.phase === 'ready' && s.coverage.used === 1 && s.screensaver.idleArmed === true,
          'single key ready on late host', from, 10000
        );

        // The host switches after the 1.2 s timeout: the saver first falls back, then notices the late switch.
        from = lateHost.log.length;
        lateHost.sendToPlugin({ type: 'startScreensaver' });
        let status = await lateHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.screensaver.profileTakeover === 'unavailable',
          'profile timeout before the late switch', from, 5000
        );
        eq(status.coverage.used, 1, 'saver shows the user key before the late switch');
        status = await lateHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === true && s.coverage.used === 15 &&
            s.screensaver.profileTakeover === 'active' && s.screensaver.fullDeckProfile === true,
          'late profile switch becomes active', from, 5000
        );
        const lateRegs = lateHost.log.slice(from).filter((m) => m.event === 'registrationScreenSaverEvent');
        check(lateRegs.length >= 1 && lateRegs[lateRegs.length - 1].context.startsWith('saverdeck-key-'), 'late switch registers with the profile key context');
        await waitUntil(() => findFullFrameBatch(lateHost, from, 'saverdeck'), 8000, 'late-switch full-deck tiles');
        check(lateHost.log.slice(from).some((m) => m.event === 'setImage' && m.context === keyCtx && m.payload.image !== PLUGIN_ICON_URL),
          'fallback shows a user image on the trigger key before the late switch');
        eq(lateHost.log.slice(from).filter((m) => m.event === 'setImage' && typeof m.context === 'string' &&
          m.context.startsWith('saverdeck-key-') && m.payload.image === PLUGIN_ICON_URL).length, 0,
          'late-switch screensaver keys never show the plugin icon');

        // Double-click: the first restore frame is dropped; the retry restores the user key.
        let pressFrom = lateHost.log.length;
        lateHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-3-2', payload: {} });
        await lateHost.waitForStatus((s) => s.screensaver.active === true && s.screensaver.pressCount === 1, 'late saver first click', pressFrom, 3000);
        await sleep(150);
        pressFrom = lateHost.log.length;
        lateHost.send({ event: 'keyUp', action: TILE_UUID, context: 'saverdeck-key-0-1', payload: {} });
        status = await lateHost.waitForStatus(
          (s) => s.phase === 'ready' && s.screensaver.active === false && s.gif && s.gif.demo === true &&
            s.coverage.used === 1 && s.screensaver.profileTakeover === 'off' && s.screensaver.idleArmed === true,
          'restore retry brings the user key back', pressFrom, 30000
        );
        const restoreMsgs = lateHost.log.slice(pressFrom).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '');
        check(restoreMsgs.length >= 2, 'the lost restore is sent again');
        eq(lateHost.sentLog.filter((m) => m.event === 'willAppear' && m.context === keyCtx).length, 2, 'the user key returns after the restore retry');
        await waitUntil(() => lateHost.log.slice(pressFrom).some((m) => m.event === 'setImage' && m.context === keyCtx), 6000, 'trigger key repaints after the restore retry');
        const lateRestored = lateHost.log.slice(pressFrom).filter((m) => m.event === 'setImage' && m.context === keyCtx).pop();
        check(lateRestored.payload.image === PLUGIN_ICON_URL, 'the restored late-switch trigger key shows the plugin icon');
        await sleep(900);
        eq(lateHost.log.slice(pressFrom).filter((m) => m.event === 'switchToProfile' && m.payload && m.payload.profile === '').length, 2, 'restore retries stop once the user key returns');
        eq(lateHost.piRoutingErrors.length, 0, 'no PI routing errors in the late-switch host');
        eq(lateHost.protocolError, null, 'no protocol errors in the late-switch host');
        lateHost.closePi('pi-late-1');
      } finally {
        await stopChild(lateChild);
        await lateHost.stop();
      }
    });
  } catch (err) {
    console.error('\nFAILED: ' + (err && err.message ? err.message : err));
    console.error(debugSummary(host, child));
    throw err;
  } finally {
    clearTimeout(overallTimer);
    try { if (child) await stopChild(child); } catch (_) { /* ignore */ }
    try { await host.stop(); } catch (_) { /* ignore */ }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }

  console.log(`\nAll checks passed (${checkCount} checks in ${stepCount} steps).`);
}

main().catch((err) => {
  if (err && err.stack) console.error(err.stack);
  process.exit(1);
});
