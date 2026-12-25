# GIF Deck

A free Stream Dock / Stream Controller plugin that plays **one animated GIF across all 15 keys (5 × 3)** of the Soomfon Stream Deck **XF-CN001_2E0B Black** — and never touches the side info screen on the right.

![GIF Deck device preview](preview/device-preview.png)

The preview above is built from the plugin's own rendered tiles for the bundled demo GIF.

## Features

- **Full deck coverage**: one GIF is split into 15 live keys. The 3 view-only info slots on the right (column 5) are ignored by design; the plugin sends no images or commands to them.
- **Free and local**: decoding and rendering run on your PC with the Node.js runtime already inside Stream Controller. No account, no cloud, no tracking.
- **Proper GIF playback**: disposal methods, transparency, frame delays, looping and speed control are handled by the plugin, not by one stretched icon.
- **Key-gap aware**: the picture is laid out on a virtual 5 × 3 panel that matches the CN001 key pitch, so lines and circles continue across the gaps between keys.
- **Control panel**: choose a GIF, see its metadata, pause/resume, change speed, fit mode and gap matching. Pressing any GIF key also pauses or resumes playback.
- **Remembers everything**: the latest GIF and settings survive app and PC restarts. A bundled demo animation plays right after install.
- **Included scene**: the scene file (`release/GIF Deck.streamDockProfile`, release download `GIF-Deck.streamDockProfile`) assigns the action to all 15 keys. Importing it was not exercised in the live app for this release; see *Verification status*.

## Requirements

| Item | Requirement |
| --- | --- |
| Device | Soomfon Stream Deck XF-CN001_2E0B Black (5 × 3 LCD keys + side info screen) |
| App | Stream Controller 3.10.188.226 or newer (built for the app version installed here, 3.10.206.1103) |
| OS | Windows 10+ or macOS 11+ with SDK version 3 / Node.js 20 plugin support |

## Install

### Option A — run the installer (Windows)

1. Download or clone this repository, or download and unzip the release archive.
2. Quit Stream Controller completely, including the tray icon.
3. Double-click `install.bat` in the project folder. It copies the built plugin from `release\GIF-Deck-Plugin.zip` into `%APPDATA%\HotSpot\StreamDock\plugins\com.freebuff.streamdock.gifdeck.sdPlugin`.
4. Start Stream Controller again.

macOS: double-click `install-mac.command` (installs to `~/Library/Application Support/HotSpot/StreamDock/plugins`). If macOS refuses to run it, run `chmod +x install-mac.command` once in Terminal.

### Option B — manual install

1. Quit Stream Controller completely.
2. Extract `GIF-Deck-Plugin.zip` from the [latest release](https://github.com/MeltdownCore/streamdock-gif-deck/releases/latest) (or from `release/` in this repository) into the app's plugins folder:
   - Windows: `%APPDATA%\HotSpot\StreamDock\plugins`
   - macOS: `~/Library/Application Support/HotSpot/StreamDock/plugins`
   - The result must be a folder named `com.freebuff.streamdock.gifdeck.sdPlugin` that contains `manifest.json`.
   - The release asset named `com.freebuff.streamdock.gifdeck.sdPlugin` is the same ZIP file with a store-style name. Rename it to end in `.zip` if you want to extract it manually.
3. Start Stream Controller and look for the **GIF Deck** category with the **Full Deck GIF** action.

### Fill the 15 keys

**Fast way — import the bundled scene (not exercised in the live app here):**

1. In Stream Controller open **Settings → Scenes**, choose **Import Scene**, and pick the scene file: `GIF-Deck.streamDockProfile` from the release download, `release/GIF Deck.streamDockProfile` from this repository, or `extras/GIF Deck.streamDockProfile` inside the installed plugin. These are the same scene; GitHub replaces the space in the release asset name with a hyphen.
2. Switch to the imported **GIF Deck** scene. The scene file assigns **Full Deck GIF** to all 15 keys (`0,0`…`4,2`) and contains no info-screen widgets or other actions.
3. This import path was not run inside the live app for this release. If the scene does not import as expected, use the manual way below.

**Manual way:** drag **Full Deck GIF** onto each of the 15 keys. A single key shows only its part of the picture. The settings panel tracks coverage (`n / 15 keys ready`) and tells you how many keys are still empty. The info column is never tracked, even if the app reports it.

### Choose a GIF

Select any **Full Deck GIF** key and use its settings panel:

- **Choose GIF…** uploads a `.gif` from your computer and saves it for the deck. Uploads go directly to the locally running plugin in 48 KB chunks; nothing goes over the internet.
- **Use demo** returns to the bundled demo animation and removes your saved upload.
- The panel shows the GIF name, dimensions, frame count and loop duration.

## Settings

| Setting | What it does |
| --- | --- |
| **Speed** | 0.5×, 0.75×, 1× (original), 1.25×, 1.5× or 2×. Applies without re-uploading the GIF. |
| **Playback** | Pause / Resume. Pressing any GIF key on the deck also toggles pause/resume. |
| **Picture fit** | **Fill deck** scales the GIF to cover the whole panel and crops overflow (default). **Fit whole GIF** keeps the full frame and adds black bars. |
| **Match the gaps between keys** | On by default. Places the picture on a virtual panel of 144 px keys with 56 px spaces (the CN001's ~13.5 mm keys and ~5.25 mm gaps), so straight lines stay aligned across keys. Turn it off for a gapless 5 × 3 mosaic: edges line up at key borders, but the physical gaps make lines step slightly. |

All Full Deck GIF keys share the same GIF, options, layout and frame clock.

## Limits and behavior

- GIF file size: **32 MB** maximum.
- Picture size: **2048 × 2048** pixels maximum.
- Frames: **240** maximum, also capped by total pixel work and a 160 MB rendered-tile cache. Very long or very complex GIFs can be rejected with a message instead of using too much memory.
- A delay of 0 or 0.01 s is treated as 0.1 s, as browsers do. The shortest rendered frame delay is 33 ms.
- Decoding follows the GIF disposal rules: restore to background clears to black, and restore to previous restores the previous canvas. Transparent pixels and letterbox bars render as black.
- Key tiles are rendered at the size the app reports for keys, clamped to 48–192 px, defaulting to 144 × 144 px. This release is tuned for the CN001's 5 × 3 keypad.
- If a key is removed or the layer changes, the remaining keys keep playing; with no GIF Deck keys visible, playback stops.
- If the saved GIF file is missing, the demo plays and the panel shows a note.
- Plugin log: `plugin/log/plugin.log` inside the installed plugin folder (rotates at 2 MB, at most one old file).

## How it works

- `plugin/index.js` is a single bundled Node.js 20 script with no runtime npm dependencies. It connects to Stream Controller's local WebSocket (the SDK plugin protocol), registers as `com.freebuff.streamdock.gifdeck`, and tracks only Keypad actions whose UUID is `com.freebuff.streamdock.gifdeck.tile`.
- The GIF is decoded with the bundled MIT-licensed `omggif` decoder, composited frame by frame, and cut directly into 15 PNG tiles per frame with bilinear sampling. One timer drives `setImage` for all keys, so the frame stays synchronized across the deck.
- The settings panel (`propertyInspector/`) is plain HTML/CSS/JS. It talks to the backend with `sendToPlugin` / `sendToPropertyInspector` and uploads GIFs in 48 KB base64 chunks with acknowledgements. Replies use the action-instance context that the host sends in `propertyInspectorDidAppear`; the PI's own UUID is only a fallback for hosts that never send that event.
- State is saved in Stream Controller global settings and mirrored to `state.json` in `%APPDATA%\HotSpot\StreamDock\pluginData\com.freebuff.streamdock.gifdeck` (Windows) or `~/Library/Application Support/HotSpot/StreamDock/pluginData/com.freebuff.streamdock.gifdeck` (macOS). The active GIF is kept in a `gifs/` folder there; old uploads are removed automatically.

## Project layout

```
gif-deck/
├─ src/
│  ├─ manifest.json                 Plugin manifest (SDK 3, Node.js 20)
│  ├─ plugin/                       Backend source (WS client, PNG writer, GIF engine, main)
│  └─ propertyInspector/            Settings panel source
├─ assets/                          Generated icons, splash tiles, demo.gif
├─ tools/
│  ├─ make_assets.py                Draws icons, splash tiles and the demo GIF (Pillow)
│  ├─ preview.js                    Renders demo frames through the real engine
│  ├─ build.py                      Bundles, packages, validates, writes previews
│  └─ selftest.js                   Unit + mock-host integration tests
├─ preview/                         README preview images
├─ release/                         Release assets: plugin ZIP (two names) + scene
├─ com.freebuff.streamdock.gifdeck.sdPlugin/   Built plugin folder
├─ install.bat / install-mac.command
├─ README.md, LICENSE, THIRD_PARTY_NOTICES.md
```

## Build from source

Prerequisites: Bun (bundler), Python 3.10+ with Pillow (to regenerate artwork), Node.js 20+ (to run the self-test).

```bash
bun install
python tools/make_assets.py      # optional: regenerate icons, demo.gif, preview images
python tools/build.py            # bundle, build scene + ZIPs, previews, validation
node tools/selftest.js           # 441 checks with a mock Stream Controller host
```

- `python tools/build.py --refresh-assets` regenerates the artwork first.
- `bun run build` and `bun run test` are shortcuts for the same commands.
- End users do not need Bun, Python or `node_modules`; the plugin is bundled on its own.

## Verification status

Checked for this release:

- Build validation: manifest paths, demo GIF signature, 15 splash tiles, scene contains exactly 15 Keypad actions for `0,0`…`4,2` (no info slots), and the release ZIP has the plugin folder, manifest, backend, scene and no logs.
- `node tools/selftest.js`: **441 checks in 15 steps, all passing**:
  - PNG encoder round-trip (signature, chunk CRCs, pixel data).
  - GIF engine: delay normalization, speed scaling, disposal 2 (restore to background) and disposal 3 (restore to previous), transparent pixels → black, 5 × 3 geometry, 15 tiles per frame, cancellation.
  - Bundled plugin against a local mock host: register + demo prepared, 15 keys receive 15 unique 144 × 144 PNG tiles, **zero images sent to info contexts** (including `controller: ""`, `controller: "Information"`, column 5 and a mixed-in slot), synchronized frame updates, key press pause/resume, speed change, fit/gaps rebuilds, oversize upload rejection, multi-chunk upload + save + persisted state + global settings, invalid GIF rejection without changing the active GIF, restart restoring the disk state, switching to demo, repeated demo switch, and clean exit when the host socket closes with no uncaught errors in the log.
  - Property Inspector routing against the real-app rules: the mock host opens the panel with `propertyInspectorDidAppear` (action-instance context) and drops any `sendToPropertyInspector` that does not use the active context, so the PI UUID is never accepted as a reply context. It checks the status pushed on appear, every reply during options/upload/demo flows, that closing the panel stops all PI messages and cancels a pending upload, that reopening with a new context gets a clean status and routed replies, and that the first status after `uploadDone` already shows `uploadBusy: false`.
- Settings panel opened in Chromium against a mock host with the real bundled plugin (before the reply-context fix; the updated routing is covered by the self-test above): coverage showed 5/15 then 15/15, info widgets were ignored, a GIF uploaded through the panel's own code appeared with metadata, and pause/resume, speed 1.5×, fit switching and Use demo all worked, with no console or network errors.
- `preview/device-preview.png` was composed from the plugin engine's real tiles for frame 0 of the demo GIF.

Not checked here:

- Loading this plugin inside the real Stream Controller process and playing it on physical CN001 hardware (the running app was left untouched).
- Importing `GIF Deck.streamDockProfile` through the app's Scenes dialog, and physical key presses on the deck.
- macOS. The code uses the macOS paths, but only Windows was exercised.

If something differs on your deck (for example the app reports a different key pixel size, or gap alignment looks slightly off), check `plugin/log/plugin.log` and the coverage count in the panel.

## License

MIT © 2026 MeltdownCore. GIF decoding uses [omggif](https://github.com/deanm/omggif) by Dean McNamee (MIT); see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
