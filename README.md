# GIF Deck

A free Stream Dock / Stream Controller plugin that plays **one animated GIF** — or a **looping screen saver playlist of GIFs, PNGs and JPGs** — across all 15 keys (5 × 3) of the Soomfon Stream Deck **XF-CN001_2E0B Black**, and never touches the side info screen on the right.

![GIF Deck device preview](preview/device-preview.png)

The preview above is built from the plugin's own rendered tiles for the bundled demo GIF.

## Features

- **Full deck coverage**: one picture is split into 15 live keys. The 3 view-only info slots on the right (column 5) are ignored by design; the plugin sends no images or commands to them.
- **Screen saver playlist (new in 1.1.0)**: add up to 200 GIFs, PNGs and JPGs and let the deck rotate through them. Every item fills the whole deck for 30 seconds, 1 minute (default), 2 minutes or 5 minutes. GIFs loop inside their turn; still images stay still. The playlist loops until you press **any GIF Deck key** on the deck — that stops the screen saver and brings back your main GIF. The screen saver keeps running across app restarts if it was running when the app closed.
- **Free and local**: decoding and rendering run on your PC with the Node.js runtime already inside Stream Controller. No account, no cloud, no tracking.
- **Proper GIF playback**: disposal methods, transparency, frame delays, looping and speed control are handled by the plugin, not by one stretched icon.
- **Key-gap aware**: the picture is laid out on a virtual 5 × 3 panel that matches the CN001 key pitch, so lines and circles continue across the gaps between keys. The same layout is used for GIF frames and still images.
- **Two-tab control panel**: **Single GIF** for the main GIF and playback, **Screensaver** for the playlist, interval, start/stop, countdown and live status. Pressing any GIF key pauses or resumes the main GIF when the screen saver is off.
- **Remembers everything**: the main GIF, options, playlist, interval and running state survive app and PC restarts. A bundled demo animation plays right after install.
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

**Upgrading from 1.0.0:** replace the plugin folder with the 1.1.0 files, then restart Stream Controller. Your saved GIF and options are kept; the settings file is upgraded automatically (state version 1 → 2) with an empty playlist.

### Fill the 15 keys

**Fast way — import the bundled scene (not exercised in the live app here):**

1. In Stream Controller open **Settings → Scenes**, choose **Import Scene**, and pick the scene file: `GIF-Deck.streamDockProfile` from the release download, `release/GIF Deck.streamDockProfile` from this repository, or `extras/GIF Deck.streamDockProfile` inside the installed plugin. These are the same scene; GitHub replaces the space in the release asset name with a hyphen.
2. Switch to the imported **GIF Deck** scene. The scene file assigns **Full Deck GIF** to all 15 keys (`0,0`…`4,2`) and contains no info-screen widgets or other actions.
3. This import path was not run inside the live app for this release. If the scene does not import as expected, use the manual way below.

**Manual way:** drag **Full Deck GIF** onto each of the 15 keys. A single key shows only its part of the picture. The settings panel tracks coverage (`n / 15 keys ready`) and tells you how many keys are still empty. The info column is never tracked, even if the app reports it.

### Single GIF tab

Select any **Full Deck GIF** key and open its settings panel:

- **Choose GIF…** uploads a `.gif` from your computer and saves it as the main GIF. Uploads go directly to the locally running plugin in 48 KB chunks; nothing goes over the internet.
- **Use demo** returns to the bundled demo animation and removes your saved upload. It also stops a running screen saver.
- The panel shows the GIF name, dimensions, frame count, loop duration and file size.

### Screensaver tab

Open the **Screensaver** tab in the same settings panel. The tab shows a green dot while the screen saver is running, and the panel opens on this tab automatically when you open it during a running screen saver.

- **Change every**: 30 seconds, **1 minute** (default), 2 minutes or 5 minutes.
- **Start screensaver / Stop screensaver**: starts the loop, or stops it and returns to the main GIF.
- **Add GIFs or images…**: select one or many `.gif`, `.png`, `.jpg` / `.jpeg` files. Each valid file is uploaded, checked and appended to the playlist; the panel reports how many were added and names any files it skipped.
- **Playlist**: every entry shows its number, format badge (GIF / PNG / JPEG), name, dimensions and (for GIFs) frame count and loop length. The item on screen is highlighted with **Now showing**. Use **↑ / ↓** to reorder and **✕** to remove.
- While the screen saver is on, the banner shows the current item and a countdown to the next change. **Pressing any GIF Deck key on the deck stops the screen saver and returns to the main GIF.** The **Stop screensaver** button does the same from the panel. Uploading a new main GIF or pressing **Use demo** also stops it.
- Playlist items live in their own folder, separate from the main GIF. Changing the main GIF never changes the playlist, and removing playlist items never deletes the main GIF.
- You can keep editing the playlist while the screen saver runs: removing the item that is on screen moves straight to the next item, and moving items keeps the current picture playing without resetting its countdown. Adding files to a running screen saver takes effect on the next loop.
- If a single item is in the playlist, the loop still reloads it every interval. A still image does not animate between intervals.

## Settings

**Single GIF tab**

| Setting | What it does |
| --- | --- |
| **Speed** | 0.5×, 0.75×, 1× (original), 1.25×, 1.5× or 2×. Applies without re-uploading the GIF. GIF items in the screen saver use the same speed. |
| **Playback** | Pause / Resume. Pressing any GIF key on the deck also toggles pause/resume while the screen saver is off. Pause is disabled while the screen saver runs. |
| **Picture fit** | **Fill deck** scales the picture to cover the whole panel and crops overflow (default). **Fit whole GIF / image** keeps the full frame and adds black bars. Applies to GIFs and still images. |
| **Match the gaps between keys** | On by default. Places the picture on a virtual panel of 144 px keys with 56 px spaces (the CN001's ~13.5 mm keys and ~5.25 mm gaps), so straight lines stay aligned across keys. Turn it off for a gapless 5 × 3 mosaic: edges line up at key borders, but the physical gaps make lines step slightly. Applies to GIFs and still images. |

**Screensaver tab**

| Setting | What it does |
| --- | --- |
| **Change every** | Time each playlist item stays on the deck: 30 seconds, 1 minute (default), 2 minutes or 5 minutes. The interval restarts when an item appears and when you change it during a running screen saver. |
| **Start / Stop screensaver** | Starts the playlist loop, or stops it and goes back to the main GIF. |
| **Playlist ↑ / ↓ / ✕** | Reorder or remove items. Removing the current item shows the next one immediately; removing the last item stops the screen saver and returns to the main GIF. |

All Full Deck GIF keys share the same main GIF, playlist, options, layout and timers.

## Limits and behavior

- **Main GIF**: 32 MB maximum, 2048 × 2048 pixels maximum, 240 frames maximum, also capped by total pixel work and a 160 MB rendered-tile cache. Very long or very complex GIFs can be rejected with a message instead of using too much memory.
- **Screen saver playlist**: up to **200 items**. Each GIF follows the same limits as the main GIF (32 MB, 2048 × 2048, 240 frames). Each PNG or JPEG can be up to **32 MB** and **2048 × 2048 pixels**; larger pixel sizes are rejected from the file header before decoding.
- **File checks**: a playlist file must be a real GIF, PNG or JPEG (checked from its bytes). Duplicate files (same content) are rejected. A file that cannot be decoded or rendered is skipped with a message and never enters the playlist; a preflight build checks each file before it is saved into the playlist.
- **Item timing**: each item gets its full interval after it has been prepared and shown. GIF frames animate during that turn; still images stay on screen without repaint traffic. When the interval ends, the next item loads; after the last item the loop wraps to the first.
- **Pressing a key while the screen saver runs**: any key running **Full Deck GIF** stops the screen saver, saves `running: false` and rebuilds the main GIF. Normal pause/resume returns on the next key press. Stop, the wake key, a main GIF upload and **Use demo** all clear the saved running flag, so the screen saver does not come back by itself after one of those actions.
- **Restart behavior**: if the screen saver was running when the plugin stopped, it resumes on the next plugin start from the first playlist item that still exists on disk. If the main GIF upload was in progress when the plugin stopped, only fully saved uploads are kept.
- **Missing or broken files**: if a playlist file is missing, it is skipped. If none of the playlist files can be read, the screen saver stops and the main GIF plays with a note in the panel. If a file fails to render during playback, that item is removed from the playlist and the next item loads; if none remain, the screen saver stops.
- **A delay of 0 or 0.01 s** in a GIF is treated as 0.1 s, as browsers do. The shortest rendered frame delay is 33 ms.
- **Decoding rules**: GIF decoding follows disposal rules (restore to background clears to black, restore to previous restores the previous canvas). Transparent pixels and letterbox bars render as black. PNG (including RGBA/alpha and RGB) and JPEG images are decoded to RGBA locally.
- **Key tiles** are rendered at the size the app reports for keys, clamped to 48–192 px, defaulting to 144 × 144 px. This release is tuned for the CN001's 5 × 3 keypad.
- If a key is removed or the layer changes, the remaining keys keep playing; with no GIF Deck keys visible, playback and the screen saver timer pause until keys return.
- If the saved main GIF file is missing, the demo plays and the panel shows a note.
- Plugin log: `plugin/log/plugin.log` inside the installed plugin folder (rotates at 2 MB, at most one old file).

## How it works

- `plugin/index.js` is a single bundled Node.js 20 script with no runtime npm dependencies. It connects to Stream Controller's local WebSocket (the SDK plugin protocol), registers as `com.freebuff.streamdock.gifdeck`, and tracks only Keypad actions whose UUID is `com.freebuff.streamdock.gifdeck.tile`.
- The main GIF and GIF playlist items are decoded with the bundled MIT-licensed `omggif` decoder, composited frame by frame, and cut directly into 15 PNG tiles per frame with bilinear sampling. One timer drives `setImage` for all keys, so the frame stays synchronized across the deck.
- PNG and JPEG playlist images are decoded with the bundled `pngjs` (MIT) and `jpeg-js` (BSD-3-Clause) libraries, then laid out with the same gap-aware panel sampler as GIF frames to produce one still tileset (15 keys). The libraries are bundled into `plugin/index.js`; end users install nothing extra.
- The screen saver is a separate playback state in the backend. When it is active, a second timer (`intervalSec`, default 60 s) advances the playlist index and rebuilds tiles for the next item. A key press on a GIF Deck action while the screen saver is active calls the stop path instead of the pause toggle. The main GIF stays saved the whole time and returns when the screen saver stops.
- The settings panel (`propertyInspector/`) is plain HTML/CSS/JS with two tabs. It talks to the backend with `sendToPlugin` / `sendToPropertyInspector` and uploads files in 48 KB base64 chunks with acknowledgements. `uploadStart` carries a `target` (`main` or `playlist`). Playlist commands are `startScreensaver`, `stopScreensaver`, `setSaverOptions`, `removeSaverItem` and `moveSaverItem`; the panel refreshes its status and countdown once per second. Replies use the action-instance context that the host sends in `propertyInspectorDidAppear`; the PI's own UUID is only a fallback for hosts that never send that event.
- State is saved in Stream Controller global settings and mirrored to `state.json` (state version 2) in `%APPDATA%\HotSpot\StreamDock\pluginData\com.freebuff.streamdock.gifdeck` (Windows) or `~/Library/Application Support/HotSpot/StreamDock/pluginData/com.freebuff.streamdock.gifdeck` (macOS). The active main GIF is kept in `gifs/`; playlist files are kept in `media/` as `<content-hash>.<gif|png|jpg>`. Old main uploads and removed playlist files are pruned automatically. Version 1 state files load and upgrade automatically.
- Self-test hook: the environment variable `GIFDECK_TEST_SAVER_MS` (≥ 200 ms) overrides the screen saver interval in the backend so the mock-host self-test can exercise the minute loop quickly. The saved interval in `state.json` stays 30/60/120/300 seconds; normal users never set this variable.

## Project layout

```
gif-deck/
├─ src/
│  ├─ manifest.json                 Plugin manifest (SDK 3, Node.js 20)
│  ├─ plugin/                       Backend source (WS client, PNG writer, GIF engine, image engine, main)
│  └─ propertyInspector/            Settings panel source (Single GIF + Screensaver tabs)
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
node tools/selftest.js           # 891 checks with a mock Stream Controller host
```

- `python tools/build.py --refresh-assets` regenerates the artwork first.
- `bun run build` and `bun run test` are shortcuts for the same commands.
- End users do not need Bun, Python or `node_modules`; the plugin is bundled on its own (about 220 KB, including `omggif`, `pngjs` and `jpeg-js`).

## Verification status

Checked for this release:

- Build validation: manifest paths, demo GIF signature, 15 splash tiles, scene contains exactly 15 Keypad actions for `0,0`…`4,2` (no info slots), and the release ZIP has the plugin folder, manifest, backend, settings panel, scene and no logs.
- `node tools/selftest.js`: **891 checks in 24 steps, all passing**:
  - PNG encoder round-trip (signature, chunk CRCs, pixel data).
  - GIF engine: delay normalization, speed scaling, disposal 2 (restore to background) and disposal 3 (restore to previous), transparent pixels → black, 5 × 3 geometry, 15 tiles per frame, cancellation.
  - Image engine: media format detection, PNG decode (RGBA with alpha, RGB), JPEG decode, empty/corrupt/non-image rejection, 32 MB byte limit, 2048 × 2048 limit from the PNG header, one-frame tilesets with 15 tiles, fit-mode black bars, fill-mode crop.
  - Property Inspector client (the real `pi.js` loaded in a Node VM with a stub DOM): a backend error during `uploadStart`, chunk upload or `uploadEnd` settles the waiting request at once with the real message, an abort for a different upload id is ignored, a matching `uploadAck` and a normal `uploadDone` resolve, and a rejected demo switch releases the demo lock and shows the reason.
  - Bundled plugin against a local mock host: register + demo prepared, 15 keys receive 15 unique 144 × 144 PNG tiles, **zero images sent to info contexts** (including `controller: ""`, `controller: "Information"`, column 5 and a mixed-in slot), synchronized frame updates, key press pause/resume, speed change, fit/gaps rebuilds, oversize upload rejection, multi-chunk upload + save + persisted state + global settings, invalid GIF rejection without changing the active GIF.
  - Screen saver flows: playlist upload of GIF, PNG and JPEG; rejection of non-media, oversized files, oversized PNG dimensions and duplicate content; default interval 60 s and offered intervals 30/60/120/300; interval validation and persistence; reorder up/down; remove and media folder cleanup (main GIF untouched); start and loop through GIF → JPEG → PNG → wrap with 15 distinct tiles painted for each item and no repaint traffic while a still image is shown; pause ignored during the screen saver; key press wake stops the screen saver, restores the main GIF, saves `running: false`, paints the main GIF again, stays off past one interval, and normal pause/resume works on later presses; playlist edits while running (removing the current item advances, moving items keeps the current item and countdown, the timer keeps looping); Stop button; restart with a running screen saver resumes from the first item with the saved main GIF and playlist; removing the last item stops the screen saver; main GIF upload while the screen saver runs stops it; Use demo while the screen saver runs stops it and keeps the playlist; repeated demo switch.
  - Upgrade and limits: a version 1 `state.json` and a version 1 global-settings broadcast load with the saved GIF, fit, gaps and speed; the playlist starts empty and the state is upgraded to version 2 both on disk and in app settings. A seeded full playlist of 200 items keeps all 200 files; a 201st playlist upload is rejected with the cap message while a main GIF upload is still accepted.
  - Property Inspector routing against the real-app rules: the mock host opens the panel with `propertyInspectorDidAppear` (action-instance context) and drops any `sendToPropertyInspector` that does not use the active context, so the PI UUID is never accepted as a reply context. It checks the status pushed on appear, every reply during options/upload/demo/screen saver flows, that closing the panel stops all PI messages and cancels a pending upload, that reopening with a new context gets a clean status (with the playlist kept) and routed replies, and that the first status after `uploadDone` already shows `uploadBusy: false`.
- Settings panel opened in Chromium against a mock host running the real bundled plugin and the panel's own code: coverage showed 15/15; Single GIF and Screensaver tabs switched correctly; three files (96 × 64 PNG, 80 × 60 JPEG, 620 × 357 48-frame GIF) were added through the file input's change path and appeared with badges, sizes and GIF metadata; a text file, a fake PNG and a duplicate PNG were rejected with messages; reorder buttons changed the order and restored it; interval changes showed 30 seconds, 5 minutes and 1 minute; Start showed ON, countdown, **Now showing**, item loading progress and disabled controls while preparing; the loop advanced through the items and wrapped; the Single GIF tab showed the main GIF and disabled Pause while the screen saver ran; a deck key event stopped the screen saver and returned to the main GIF; removing the current item through the list advanced to the next item while the screen saver kept running; the Stop button returned to the main GIF; a 3.9 MB GIF upload through the Single GIF tab showed upload/prepare progress and finished with the new name and metadata; Use demo restored the demo. No console or page errors were recorded. (This check used a temporary harness in the system temp folder; no harness files are included in the repository.)
- `preview/device-preview.png` was composed from the plugin engine's real tiles for frame 0 of the demo GIF.

Not checked here:

- Loading this plugin inside the real Stream Controller process and playing it on physical CN001 hardware (the running app was left untouched, and nothing was installed into AppData).
- Importing `GIF Deck.streamDockProfile` through the app's Scenes dialog, and physical key presses on the deck.
- A full 60-second screen saver turn in real time, overnight looping and a near-200-item playlist on hardware. The timer loop is covered by tests with `GIFDECK_TEST_SAVER_MS` set to 1.5 s (self-test) and 3.5 s (browser check); the stored interval remains 60 s in those runs.
- macOS. The code uses the macOS paths, but only Windows was exercised.

If something differs on your deck (for example the app reports a different key pixel size, or gap alignment looks slightly off), check `plugin/log/plugin.log` and the coverage count in the panel.

## License

MIT © 2026 MeltdownCore. GIF decoding uses [omggif](https://github.com/deanm/omggif) by Dean McNamee (MIT); PNG decoding uses [pngjs](https://github.com/pngjs/pngjs) (MIT); JPEG decoding uses [jpeg-js](https://github.com/jpeg-js/jpeg-js) by Eugene Ware (BSD-3-Clause). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
