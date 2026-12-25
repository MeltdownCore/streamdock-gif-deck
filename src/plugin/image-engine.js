'use strict';

/*
 * Static image support for GIF Deck screensaver playlists (PNG and JPEG).
 *
 * Images are decoded locally to RGBA and laid out with the same gap-aware
 * panel sampler as GIF frames, so one image fills all 15 keys as one still
 * frame. Pixel dimensions and byte size are checked before decoding so an
 * oversized file cannot allocate its full pixel buffer first.
 */

const { PNG } = require('pngjs');
const jpeg = require('jpeg-js');
const {
  LIMITS,
  GifError,
  normalizeOptions,
  buildPanel,
  buildSampler,
  tileRgbaFrame,
  formatBytes,
} = require('./gif-engine');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Detect a supported media format from the file bytes. */
function detectMediaFormat(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) return '';
  if (buffer.length >= 6) {
    const head = buffer.toString('ascii', 0, 6);
    if (head === 'GIF87a' || head === 'GIF89a') return 'gif';
  }
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIG)) return 'png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  return '';
}

function readPngSize(buffer) {
  // Signature (8) + IHDR length (4) + "IHDR" (4) + width (4) + height (4)
  if (buffer.length < 24 || buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw new GifError('corrupt', 'This PNG image is damaged or uses a format the plugin cannot read.');
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function readJpegSize(buffer) {
  let offset = 2;
  while (offset + 3 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset++; continue; }
    while (offset < buffer.length && buffer[offset] === 0xff) offset++;
    if (offset >= buffer.length) break;
    const marker = buffer[offset++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda) break;
    if (offset + 1 >= buffer.length) break;
    const length = buffer.readUInt16BE(offset);
    if (length < 2) break;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 7 > buffer.length) break;
      return { height: buffer.readUInt16BE(offset + 3), width: buffer.readUInt16BE(offset + 5) };
    }
    offset += length;
  }
  throw new GifError('corrupt', 'This JPEG image is damaged or uses a format the plugin cannot read.');
}

function checkDimensions(width, height, what) {
  if (!width || !height) {
    throw new GifError('corrupt', `This ${what} has no picture size.`);
  }
  if (width > LIMITS.maxDimension || height > LIMITS.maxDimension) {
    throw new GifError('too_big', `This ${what} is ${width} × ${height} pixels. The maximum is 2048 × 2048.`);
  }
}

/**
 * Decode a PNG or JPEG buffer to RGBA pixels.
 * @returns {{format:'png'|'jpeg', width:number, height:number, data:Buffer, bytes:number}}
 */
function inspectImage(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new GifError('empty', 'This file is empty.');
  }
  if (buffer.length > LIMITS.maxSourceBytes) {
    throw new GifError('too_large', `This file is ${formatBytes(buffer.length)}. The maximum is 32 MB.`);
  }
  const format = detectMediaFormat(buffer);
  if (format === 'png') {
    const size = readPngSize(buffer);
    checkDimensions(size.width, size.height, 'PNG');
    let png;
    try {
      png = PNG.sync.read(buffer);
    } catch (_) {
      throw new GifError('corrupt', 'This PNG image is damaged or uses a format the plugin cannot read. Try a standard PNG.');
    }
    checkDimensions(png.width, png.height, 'PNG');
    return { format: 'png', width: png.width, height: png.height, data: png.data, bytes: buffer.length };
  }
  if (format === 'jpeg') {
    const size = readJpegSize(buffer);
    checkDimensions(size.width, size.height, 'image');
    let decoded;
    try {
      decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
    } catch (_) {
      throw new GifError('corrupt', 'This JPEG image is damaged or uses a format the plugin cannot read. Try a standard JPEG.');
    }
    checkDimensions(decoded.width, decoded.height, 'image');
    return { format: 'jpeg', width: decoded.width, height: decoded.height, data: decoded.data, bytes: buffer.length };
  }
  throw new GifError('not_image', 'This file is not a PNG or JPEG image.');
}

/** Build a one-frame tileset for a decoded image, using the GIF layout rules. */
function buildStillFrames(image, rawOptions, layout, buildOptions) {
  const options = normalizeOptions(rawOptions);
  const l = layout || {};
  const panel = buildPanel({
    cols: l.cols === undefined ? LIMITS.cols : l.cols,
    rows: l.rows === undefined ? LIMITS.rows : l.rows,
    tileSize: l.tileSize === undefined ? LIMITS.defaultTile : l.tileSize,
    gaps: options.gaps,
  });
  const sampler = buildSampler(panel, image.width, image.height, options.fit);
  const { tiles, bytes, panelImage } = tileRgbaFrame(image.data, image.width, sampler, panel, buildOptions);
  if (bytes > LIMITS.maxCacheBytes) {
    throw new GifError('too_much_memory', 'This image has too much detail to prepare. Try a smaller image.');
  }
  const frame = { tiles, delayMs: 0, baseDelayMs: 0 };
  if (panelImage) frame.panelImage = panelImage;
  return {
    kind: 'image',
    format: image.format,
    width: image.width,
    height: image.height,
    loopCount: null,
    frameCount: 1,
    panel,
    frames: [frame],
    durationMs: 0,
    sourceBytes: Number(image.bytes) || 0,
    cacheBytes: bytes,
    options: { fit: options.fit, gaps: options.gaps, speed: options.speed },
  };
}

module.exports = {
  detectMediaFormat,
  inspectImage,
  buildStillFrames,
};
