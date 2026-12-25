'use strict';

/*
 * Render a couple of demo frames through the real plugin engine and write the
 * 15 PNG tiles per frame to a temporary folder. make_assets.py then composes
 * them into preview/panel-demo.png and preview/device-preview.png.
 */

const fs = require('fs');
const path = require('path');
const { buildFrames } = require('../src/plugin/gif-engine');

async function main() {
  const outDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'preview', '.tmp'));
  const tileDir = path.join(outDir, 'tiles');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(tileDir, { recursive: true });

  const demoPath = path.join(__dirname, '..', 'assets', 'demo.gif');
  const demo = fs.readFileSync(demoPath);
  const result = await buildFrames(
    demo,
    { fit: 'fill', gaps: true, speed: 1 },
    { cols: 5, rows: 3, tileSize: 144 },
    {}
  );
  const selected = [0, Math.floor(result.frames.length / 2)];
  for (let fi = 0; fi < selected.length; fi++) {
    const frame = result.frames[selected[fi]];
    for (const tile of result.panel.tiles) {
      const url = frame.tiles[tile.row * result.panel.cols + tile.col];
      const b64 = url.slice(url.indexOf(',') + 1);
      fs.writeFileSync(path.join(tileDir, `f${fi}-c${tile.col}-r${tile.row}.png`), Buffer.from(b64, 'base64'));
    }
  }
  const meta = {
    width: result.width,
    height: result.height,
    frameCount: result.frames.length,
    durationMs: result.durationMs,
    cacheBytes: result.cacheBytes,
    selected,
    panel: {
      cols: result.panel.cols,
      rows: result.panel.rows,
      tileSize: result.panel.tileSize,
      panelW: result.panel.panelW,
      panelH: result.panel.panelH,
      pitch: result.panel.pitch,
      tiles: result.panel.tiles.map((t) => ({ col: t.col, row: t.row, x: t.x, y: t.y })),
    },
  };
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2));
  console.log(
    `Preview frames from demo.gif: ${result.width}x${result.height}, ` +
    `${result.frames.length} frames, ${result.durationMs} ms loop, ` +
    `${(result.cacheBytes / 1048576).toFixed(1)} MB tile cache`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
