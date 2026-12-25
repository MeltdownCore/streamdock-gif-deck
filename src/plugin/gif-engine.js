'use strict';

/*
 * GIF Deck rendering engine.
 *
 * A GIF is decoded once, composited with the correct GIF disposal rules, and
 * cut into one PNG tile per key. The tile windows are placed on a virtual
 * panel that matches the CN001 key pitch (13.5 mm keys with 5.25 mm gaps), so
 * straight lines continue across the physical gaps between keys.
 */

const { GifReader } = require('omggif');
const { encodePngRgb } = require('./png');

const LIMITS = Object.freeze({
  maxSourceBytes: 32 * 1024 * 1024,
  maxDimension: 2048,
  maxFrames: 240,
  maxPixelsTotal: 240 * 1000 * 1000,
  maxCacheBytes: 160 * 1024 * 1024,
  minTile: 48,
  maxTile: 192,
  defaultTile: 144,
  cols: 5,
  rows: 3,
  gapRatio: 56 / 144, // 5.25 mm gap / 13.5 mm visible key, at 144 px per key
  speeds: Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 2]),
  minDelayMs: 33,
});

class GifError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GifError';
    this.code = code;
  }
}

class CancelledError extends Error {
  constructor() {
    super('Cancelled');
    this.name = 'CancelledError';
    this.cancelled = true;
    this.code = 'cancelled';
  }
}

function normalizeOptions(input) {
  const src = input && typeof input === 'object' ? input : {};
  const speed = Number(src.speed);
  return {
    fit: src.fit === 'fit' ? 'fit' : 'fill',
    gaps: src.gaps === undefined ? true : !!src.gaps,
    speed: LIMITS.speeds.includes(speed) ? speed : 1,
  };
}

/** Convert a GIF delay (hundredths of a second) to milliseconds. */
function normalizeDelay(delayCs) {
  const cs = Number(delayCs) || 0;
  // Browsers treat a zero or 1/100 s delay as 0.1 s. Do the same.
  let ms = cs <= 1 ? 100 : cs * 10;
  if (!Number.isFinite(ms)) ms = 100;
  return Math.max(LIMITS.minDelayMs, Math.min(60000, Math.round(ms)));
}

function speedDelay(baseDelayMs, speed) {
  const s = LIMITS.speeds.includes(Number(speed)) ? Number(speed) : 1;
  return Math.max(LIMITS.minDelayMs, Math.round(baseDelayMs / s));
}

function isGifBuffer(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length >= 14 &&
    buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 &&
    buffer[3] === 0x38 && (buffer[4] === 0x37 || buffer[4] === 0x39) && buffer[5] === 0x61;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}

/**
 * Validate the GIF container and its limits before the (slower) frame render.
 * @param {Buffer} buffer
 */
function inspectGif(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new GifError('empty', 'The GIF file is empty.');
  }
  if (buffer.length > LIMITS.maxSourceBytes) {
    throw new GifError('too_large', `This GIF is ${formatBytes(buffer.length)}. The maximum is 32 MB.`);
  }
  if (!isGifBuffer(buffer)) {
    throw new GifError('not_gif', 'This file is not a GIF. Choose a .gif file.');
  }
  let reader;
  try {
    reader = new GifReader(buffer);
  } catch (_) {
    throw new GifError('corrupt', 'This GIF is damaged or uses a format the plugin cannot read.');
  }
  const width = Number(reader.width);
  const height = Number(reader.height);
  const frameCount = Number(reader.numFrames());
  if (!width || !height) {
    throw new GifError('corrupt', 'This GIF has no picture size.');
  }
  if (width > LIMITS.maxDimension || height > LIMITS.maxDimension) {
    throw new GifError('too_big', `This GIF is ${width} × ${height} pixels. The maximum is 2048 × 2048.`);
  }
  if (!frameCount) {
    throw new GifError('no_frames', 'This GIF has no frames.');
  }
  if (frameCount > LIMITS.maxFrames) {
    throw new GifError('too_many_frames', `This GIF has ${frameCount} frames. The maximum is ${LIMITS.maxFrames}.`);
  }
  if (width * height * frameCount > LIMITS.maxPixelsTotal) {
    throw new GifError(
      'too_much_work',
      `This GIF is too large to prepare (${frameCount} frames at ${width} × ${height}). Try a smaller or shorter GIF.`
    );
  }
  return {
    width,
    height,
    frameCount,
    loopCount: typeof reader.loopCount === 'function' ? reader.loopCount() : null,
    reader,
  };
}

/**
 * Yield each fully composited frame. The yielded `canvas` buffer is reused, so
 * callers must read or copy it before advancing the iterator.
 */
async function* iterateCompositeFrames(reader, width, height, hooks) {
  const frameCount = reader.numFrames();
  const canvas = new Uint8Array(width * height * 4);
  let previousCanvas = null;
  let previousInfo = null;

  for (let index = 0; index < frameCount; index++) {
    if (hooks && hooks.isCancelled && hooks.isCancelled()) throw new CancelledError();

    // Apply the previous frame's disposal method before drawing this frame.
    // Stream Dock keys are square, so "restore to background" is transparent
    // pixels (shown as black by the renderer).
    if (previousInfo) {
      if (previousInfo.disposal === 2) {
        clearRect(canvas, width, height, previousInfo.x, previousInfo.y, previousInfo.width, previousInfo.height);
      } else if (previousInfo.disposal === 3 && previousCanvas) {
        canvas.set(previousCanvas);
        previousCanvas = null;
      }
    }

    const info = reader.frameInfo(index);
    if (info.disposal === 3) previousCanvas = canvas.slice();
    try {
      reader.decodeAndBlitFrameRGBA(index, canvas);
    } catch (_) {
      throw new GifError('corrupt_frame', `Frame ${index + 1} of this GIF could not be read. The GIF may be damaged.`);
    }

    yield {
      canvas,
      info,
      index,
      baseDelayMs: normalizeDelay(info.delay),
    };
    previousInfo = info;
  }
}

function clearRect(canvas, canvasWidth, canvasHeight, x, y, w, h) {
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  const x1 = Math.min(canvasWidth, x + w);
  const y1 = Math.min(canvasHeight, y + h);
  if (x1 <= x0) return;
  for (let row = y0; row < y1; row++) {
    canvas.fill(0, (row * canvasWidth + x0) * 4, (row * canvasWidth + x1) * 4);
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Build the virtual front-panel geometry for a deck.
 * Tiles are returned in row-major order: index = row * cols + col.
 */
function buildPanel(opts) {
  const o = opts || {};
  const cols = clampInt(o.cols, 1, 8, LIMITS.cols);
  const rows = clampInt(o.rows, 1, 8, LIMITS.rows);
  const tileSize = clampInt(o.tileSize, LIMITS.minTile, LIMITS.maxTile, LIMITS.defaultTile);
  const gaps = o.gaps === undefined ? true : !!o.gaps;
  const gapRatio = gaps ? Math.max(0, Number(o.gapRatio) || LIMITS.gapRatio) : 0;
  const pitch = tileSize * (1 + gapRatio);
  const panelW = Math.round((cols - 1) * pitch + tileSize);
  const panelH = Math.round((rows - 1) * pitch + tileSize);
  const tiles = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      tiles.push({
        col,
        row,
        x: Math.round(col * pitch),
        y: Math.round(row * pitch),
        size: tileSize,
      });
    }
  }
  return {
    cols,
    rows,
    tileSize,
    gaps,
    gapRatio,
    pitch,
    panelW,
    panelH,
    tiles,
    index: (col, row) => (row >= 0 && row < rows && col >= 0 && col < cols ? row * cols + col : -1),
  };
}

function buildAxisMap(start, count, scale, offset, srcSize) {
  const i0 = new Int32Array(count);
  const i1 = new Int32Array(count);
  const weight = new Float32Array(count);
  const valid = new Uint8Array(count);
  for (let k = 0; k < count; k++) {
    const destCenter = start + k + 0.5;
    let s = (destCenter - offset) / scale - 0.5;
    if (s < -0.5 || s > srcSize - 0.5) continue;
    valid[k] = 1;
    if (s < 0) s = 0;
    if (s > srcSize - 1) s = srcSize - 1;
    const a = Math.floor(s);
    i0[k] = a;
    i1[k] = Math.min(a + 1, srcSize - 1);
    weight[k] = s - a;
  }
  return { i0, i1, weight, valid };
}

/**
 * Precompute the source-to-panel mapping once per (source size, layout).
 * The mapping is separable, so only one X map per column and one Y map per row
 * are needed for smooth bilinear sampling.
 */
function buildSampler(panel, srcW, srcH, fit) {
  const mode = fit === 'fit' ? 'fit' : 'fill';
  const scale = mode === 'fit'
    ? Math.min(panel.panelW / srcW, panel.panelH / srcH)
    : Math.max(panel.panelW / srcW, panel.panelH / srcH);
  const drawW = srcW * scale;
  const drawH = srcH * scale;
  const offX = (panel.panelW - drawW) / 2;
  const offY = (panel.panelH - drawH) / 2;

  const cols = [];
  for (let col = 0; col < panel.cols; col++) {
    const tile = panel.tiles[col];
    cols.push(buildAxisMap(tile.x, panel.tileSize, scale, offX, srcW));
  }
  const rows = [];
  for (let row = 0; row < panel.rows; row++) {
    const tile = panel.tiles[row * panel.cols];
    rows.push(buildAxisMap(tile.y, panel.tileSize, scale, offY, srcH));
  }
  return { mode, srcW, srcH, scale, drawW, drawH, offX, offY, cols, rows };
}

/**
 * Render one key-sized tile from a composited RGBA frame.
 * Transparent pixels are placed over black; the PNG is RGB.
 */
function renderTile(rgba, srcW, xMap, yMap, size, out) {
  const xI0 = xMap.i0;
  const xI1 = xMap.i1;
  const xW = xMap.weight;
  const xValid = xMap.valid;
  const yI0 = yMap.i0;
  const yI1 = yMap.i1;
  const yW = yMap.weight;
  const yValid = yMap.valid;
  const rowBytes = srcW * 4;

  for (let py = 0; py < size; py++) {
    const outRow = py * size * 3;
    if (!yValid[py]) continue; // already black
    const wy = yW[py];
    const wy0 = 1 - wy;
    const r0 = yI0[py] * rowBytes;
    const r1 = yI1[py] * rowBytes;
    for (let px = 0; px < size; px++) {
      if (!xValid[px]) continue;
      const wx = xW[px];
      const wx0 = 1 - wx;
      const x0 = xI0[px] * 4;
      const x1 = xI1[px] * 4;
      const a00 = r0 + x0;
      const a10 = r0 + x1;
      const a01 = r1 + x0;
      const a11 = r1 + x1;
      const w00 = wx0 * wy0;
      const w10 = wx * wy0;
      const w01 = wx0 * wy;
      const w11 = wx * wy;
      const alpha = rgba[a00 + 3] * w00 + rgba[a10 + 3] * w10 + rgba[a01 + 3] * w01 + rgba[a11 + 3] * w11;
      if (alpha <= 0.5) continue;
      const r = rgba[a00] * w00 + rgba[a10] * w10 + rgba[a01] * w01 + rgba[a11] * w11;
      const g = rgba[a00 + 1] * w00 + rgba[a10 + 1] * w10 + rgba[a01 + 1] * w01 + rgba[a11 + 1] * w11;
      const b = rgba[a00 + 2] * w00 + rgba[a10 + 2] * w10 + rgba[a01 + 2] * w01 + rgba[a11 + 2] * w11;
      const k = alpha / 255;
      const o = outRow + px * 3;
      out[o] = Math.min(255, Math.round(r * k));
      out[o + 1] = Math.min(255, Math.round(g * k));
      out[o + 2] = Math.min(255, Math.round(b * k));
    }
  }
}

/**
 * Render and PNG-encode all key tiles for one composited RGBA frame.
 * With buildOptions.panelImage, also return one full-panel PNG that holds all
 * tiles at their real positions (black gaps). The screen saver sends it with
 * setBackground so one action key can fill the whole deck.
 */
function tileRgbaFrame(rgba, srcW, sampler, panel, buildOptions) {
  const tileCount = panel.tiles.length;
  const tiles = new Array(tileCount);
  const wantPanel = !!(buildOptions && buildOptions.panelImage);
  const panelRgb = wantPanel ? new Uint8Array(panel.panelW * panel.panelH * 3) : null;
  let bytes = 0;
  for (let t = 0; t < tileCount; t++) {
    const tile = panel.tiles[t];
    const rgb = new Uint8Array(tile.size * tile.size * 3);
    renderTile(rgba, srcW, sampler.cols[tile.col], sampler.rows[tile.row], tile.size, rgb);
    if (panelRgb) {
      const rowBytes = tile.size * 3;
      for (let py = 0; py < tile.size; py++) {
        const dst = ((tile.y + py) * panel.panelW + tile.x) * 3;
        const src = py * rowBytes;
        panelRgb.set(rgb.subarray(src, src + rowBytes), dst);
      }
    }
    const png = encodePngRgb(tile.size, tile.size, rgb, 6);
    const url = 'data:image/png;base64,' + png.toString('base64');
    bytes += url.length;
    tiles[t] = url;
  }
  let panelImage = '';
  if (panelRgb) {
    const png = encodePngRgb(panel.panelW, panel.panelH, panelRgb, 1);
    panelImage = 'data:image/png;base64,' + png.toString('base64');
    bytes += panelImage.length;
  }
  return { tiles, bytes, panelImage };
}

/**
 * Decode and tile a GIF into data-URL key frames.
 *
 * @param {Buffer} buffer GIF bytes
 * @param {object} rawOptions { fit, gaps, speed }
 * @param {object} layout { cols, rows, tileSize }
 * @param {object} hooks { onProgress(fraction), isCancelled() }
 * @param {object} [buildOptions] { panelImage } adds one full-panel PNG per frame
 */
async function buildFrames(buffer, rawOptions, layout, hooks, buildOptions) {
  const options = normalizeOptions(rawOptions);
  const inspect = inspectGif(buffer);
  const { reader, width, height, frameCount } = inspect;
  const l = layout || {};
  const panel = buildPanel({
    cols: l.cols === undefined ? LIMITS.cols : l.cols,
    rows: l.rows === undefined ? LIMITS.rows : l.rows,
    tileSize: l.tileSize === undefined ? LIMITS.defaultTile : l.tileSize,
    gaps: options.gaps,
  });
  const sampler = buildSampler(panel, width, height, options.fit);
  const frames = [];
  let cacheBytes = 0;
  let durationMs = 0;
  let processed = 0;

  for await (const composite of iterateCompositeFrames(reader, width, height, hooks)) {
    const { canvas, index, baseDelayMs } = composite;
    const delayMs = speedDelay(baseDelayMs, options.speed);
    const { tiles, bytes, panelImage } = tileRgbaFrame(canvas, width, sampler, panel, buildOptions);
    cacheBytes += bytes;
    if (cacheBytes > LIMITS.maxCacheBytes) {
      throw new GifError(
        'too_much_memory',
        'This GIF has too much detail to prepare. Try a smaller size, fewer frames, or a shorter loop.'
      );
    }

    const frame = { tiles, delayMs, baseDelayMs };
    if (panelImage) frame.panelImage = panelImage;
    frames.push(frame);
    durationMs += delayMs;
    processed = index + 1;
    if (hooks && hooks.onProgress) hooks.onProgress(processed / frameCount);
    // Let the WebSocket and property inspector stay responsive between frames.
    await new Promise((resolve) => setImmediate(resolve));
  }

  if (!frames.length) throw new GifError('no_frames', 'This GIF has no frames.');

  return {
    kind: 'gif',
    format: 'gif',
    width,
    height,
    loopCount: inspect.loopCount,
    frameCount,
    panel,
    frames,
    durationMs,
    sourceBytes: buffer.length,
    cacheBytes,
    options: { fit: options.fit, gaps: options.gaps, speed: options.speed },
  };
}

module.exports = {
  LIMITS,
  GifError,
  CancelledError,
  normalizeOptions,
  normalizeDelay,
  speedDelay,
  isGifBuffer,
  formatBytes,
  inspectGif,
  iterateCompositeFrames,
  buildPanel,
  buildSampler,
  renderTile,
  tileRgbaFrame,
  buildFrames,
};
