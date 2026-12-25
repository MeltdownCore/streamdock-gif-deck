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
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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
    this.log.push(msg);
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

  // Cancellation stops a build.
  threw = false;
  try {
    await buildFrames(solidGif, { fit: 'fill', gaps: true }, { cols: 5, rows: 3, tileSize: 96 }, { isCancelled: () => true });
  } catch (err) {
    threw = !!(err && (err.cancelled === true || err.name === 'CancelledError'));
  }
  check(threw, 'cancelled build rejects with CancelledError');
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

function debugSummary(host, child) {
  const lines = [];
  const recent = host.log.slice(-25).map((m) => {
    if (m.event === 'setImage') return `setImage context=${m.context} imageLength=${m.payload && m.payload.image ? m.payload.image.length : 0}`;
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

function spawnPlugin({ pluginDir, dataDir, tmpRoot, host }) {
  const args = [
    path.join(pluginDir, 'plugin', 'index.js'),
    '-port', String(host.port),
    '-pluginUUID', PLUGIN_UUID,
    '-registerEvent', 'registerPlugin',
    '-info', JSON.stringify({
      application: { platform: 'windows', version: '3.10.206.1103', language: 'en' },
      plugin: { uuid: PLUGIN_UUID, version: '1.0.0' },
      devices: [
        { id: 'CN001V3Device', name: 'Soomfon Stream Dock CN001', size: { columns: 5, rows: 3 }, type: 0 },
      ],
    }),
  ];
  const child = spawn(process.execPath, args, {
    cwd: tmpRoot,
    env: {
      ...process.env,
      GIFDECK_PLUGIN_ROOT: pluginDir,
      GIFDECK_DATA_DIR: dataDir,
      APPDATA: path.join(tmpRoot, 'appdata-unused'),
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

function isKeyContext(ctx) {
  return typeof ctx === 'string' && /-key-\d-\d$/.test(ctx);
}

const KEY_ORDER = [];
for (let row = 0; row < 3; row++) {
  for (let col = 0; col < 5; col++) KEY_ORDER.push([col, row]);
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

function findFullFrameBatch(host, from, tag) {
  const seq = KEY_ORDER.map(([col, row]) => `${tag}-key-${col}-${row}`);
  const keyImages = host.log.slice(from).filter((m) => m.event === 'setImage' && isKeyContext(m.context));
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
  }, 180000);

  try {
    await host.start();

    await step('Plugin registers, loads defaults, and prepares the bundled demo', async () => {
      child = spawnPlugin({ pluginDir, dataDir, tmpRoot, host });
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
      eq(status.version, '1.0.0', 'status version');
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

    async function uploadViaPI(data, name) {
      const uploadId = 'u' + Math.random().toString(36).slice(2, 10);
      let from = host.log.length;
      host.sendToPlugin({ type: 'uploadStart', uploadId, name, size: data.length });
      await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'uploadReady' &&
          m.payload.uploadId === uploadId && m.payload.size === data.length,
        'uploadReady', from, 5000
      );
      let offset = 0;
      while (offset < data.length) {
        const end = Math.min(offset + CHUNK_SIZE, data.length);
        from = host.log.length;
        host.sendToPlugin({ type: 'uploadChunk', uploadId, data: data.subarray(offset, end).toString('base64') });
        await host.waitFor(
          (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'uploadAck' &&
            m.payload.uploadId === uploadId && m.payload.received === end,
          'uploadAck', from, 5000
        );
        offset = end;
      }
      from = host.log.length;
      host.sendToPlugin({ type: 'uploadEnd', uploadId });
      const done = await host.waitFor(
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
      eq(state.version, 1, 'state version');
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

    await step('Restart restores the saved GIF when app settings are empty', async () => {
      host.closePi(PI_ACTION_RUN1);
      await sleep(40);
      await stopChild(child);
      const restartFrom = host.log.length;
      child = spawnPlugin({ pluginDir, dataDir, tmpRoot, host });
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
        (s) => s.phase === 'ready' && s.gif && s.gif.demo === false && s.gif.name === 'Test Clip.gif' && s.gif.frames === 12,
        'restored GIF status', restartFrom, 40000
      );
      checkPiRouting(host, PI_ACTION_RUN2, appearFrom, 'restarted panel');
      eq(status.options.fit, 'fill', 'restored fit');
      eq(status.options.gaps, true, 'restored gaps');
      eq(status.options.speed, 1, 'restored speed');
      check(
        host.log.slice(restartFrom).some((m) => m.event === 'setGlobalSettings' && m.payload && m.payload.gifId === savedId),
        'disk state is pushed back into global settings'
      );

      const from = host.log.length;
      appearRun(host, 'run2', infoContexts);
      const full = await host.waitForStatus((s) => s.coverage.used === 15 && s.gif && !s.gif.demo, 'coverage after restart', from, 8000);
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

    await step('Use demo switches back, removes the saved GIF, and is idempotent', async () => {
      const stepFrom = host.log.length;
      let from = host.log.length;
      host.sendToPlugin({ type: 'useDemo' });
      const done = await host.waitFor(
        (m) => m.event === 'sendToPropertyInspector' && m.payload && m.payload.type === 'demoDone',
        'demoDone', from, 40000
      );
      eq(done.payload.ok, true, 'demoDone ok');
      const status = await host.waitForStatus(
        (s) => s.phase === 'ready' && s.gif && s.gif.demo === true && s.gif.frames === 48 && s.options.fit === 'fill' && s.options.gaps === true,
        'demo status after switch', from, 40000
      );
      eq(status.gif.name, 'Demo animation', 'demo name');
      eq(status.paused, false, 'not paused after demo switch');
      eq(fs.readdirSync(path.join(dataDir, 'gifs')).length, 0, 'saved GIF pruned after switching to demo');
      const state = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
      eq(state.gifId, '', 'state cleared to demo');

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
      eq(host.protocolError, null, 'no WebSocket protocol errors during the run');
      eq(host.piRoutingErrors.length, 0, 'no misrouted PI messages in the whole run');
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
