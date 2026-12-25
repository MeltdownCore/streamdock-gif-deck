# GIF Deck

A free Stream Dock / Stream Controller plugin that plays **one animated GIF** — or a **looping screen saver playlist of GIFs, PNGs and JPGs** — across all 15 keys (5 × 3) of the Soomfon Stream Deck **XF-CN001_2E0B Black**, and never touches the side info screen on the right. In 1.2.0 the screen saver fills the whole deck even when only some keys run GIF Deck, starts from the panel button or a deck key, stops when any deck key is pressed twice, and starts by itself after 1–5 minutes without deck use.

![GIF Deck device preview](preview/device-preview.png)

The preview above is built from the plugin's own rendered tiles for the bundled demo GIF.

## Features

- **Full deck coverage**: one picture is split into 15 live keys. The 3 view-only info slots on the right (column 5) are ignored by design; the plugin sends no images or commands to them.
- **Screen saver playlist**: add up to 200 GIFs, PNGs and JPGs and let the deck rotate through them. Every item fills the whole deck for 30 seconds, 1 minute (default), 2 minutes or 5 minutes. GIFs loop inside their turn; still images stay still.
- **Full-deck screen saver (new in 1.2.0)**: the screen saver covers all 15 keys, even when only some keys (or one key) run **Full Deck GIF**. With fewer than 15 GIF Deck keys, it shows a 944 × 544 panel image through the host's full-deck background layer and keeps painting the GIF Deck keys as a fallback overlay. With all 15 keys assigned, the existing tile mode already covers the deck.
- **Start and stop controls (new in 1.2.0)**: press **Start screensaver** in the panel, or press any **Full Deck GIF** key on the deck while the screen saver is off. To stop it, press **any deck key twice**; a deck key press that starts the screen saver counts as the first press. The panel **Stop screensaver** button, a main GIF upload and **Use demo** still stop it at once.
- **Idle auto-start (new in 1.2.0)**: the screen saver starts by itself after 1–5 minutes without deck use (default 2 minutes). Auto-start can be switched off in the Screensaver tab. Panel status polling does not count as activity.
- **Free and local**: decoding and rendering run on your PC with the Node.js runtime already inside Stream Controller. No account, no cloud, no tracking.
- **Proper GIF playback**: disposal methods, transparency, frame delays, looping and speed control are handled by the plugin, not by one stretched icon.
- **Key-gap aware**: the picture is laid out on a virtual 5 × 3 panel that matches the CN001 key pitch, so lines and circles continue across the gaps between keys. The same layout is used for GIF frames and still images.
- **Two-tab control panel**: **Single GIF** for the main GIF and playback, **Screensaver** for the playlist, interval, start/stop, auto-start and idle time, countdown and live status. When the playlist is empty, pressing any GIF key pauses or resumes the main GIF as before.
- **Remembers everything**: the main GIF, options, playlist, interval, auto-start switch, idle time and running state survive app and PC restarts. A bundled demo animation plays right after install.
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

**Upgrading from 1.0.0 or 1.1.0:** replace the plugin folder with the 1.2.0 files, then restart Stream Controller. Your saved GIF, options and playlist are kept; the settings file is upgraded automatically (state version 1 or 2 → 3). New idle settings default to auto-start on with 2 minutes.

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
- **Start automatically when idle**: on by default. When on, the screen saver starts after the idle time if the playlist has a readable file and at least one **Full Deck GIF** key is on the deck.
- **Idle time**: 1, **2** (default), 3, 4 or 5 minutes. Disabled when auto-start is off. Deck key presses and releases, panel changes, uploads, playlist edits, adding or removing keys, system wake and unlock reset the countdown. The 1-second status polling while the panel is open does not reset it.
- **Start screensaver / Stop screensaver**: starts the loop, or stops it and returns to the main GIF. Pressing any **Full Deck GIF** key on the deck while the screen saver is off also starts the loop (if the playlist has no usable item, the key pauses/resumes the main GIF as before).
- **Add GIFs or images…**: select one or many `.gif`, `.png`, `.jpg` / `.jpeg` files. Each valid file is uploaded, checked and appended to the playlist; the panel reports how many were added and names any files it skipped.
- **Playlist**: every entry shows its number, format badge (GIF / PNG / JPEG), name, dimensions and (for GIFs) frame count and loop length. The item on screen is highlighted with **Now showing**. Use **↑ / ↓** to reorder and **✕** to remove.
- While the screen saver is on, the banner shows the current item, a countdown to the next change, and whether one or two presses are still needed to stop. **Press any deck key twice to stop the screen saver and return to the main GIF.** A single press keeps the screen saver on and shows the current screen again. Signals from one physical press within 250 ms count as one press. A deck key that starts the screen saver counts as the first press, so one more press stops it; panel and idle starts need two presses. The **Stop screensaver** button stops at once from the panel. Uploading a new main GIF or pressing **Use demo** also stops it.
- When not all 15 keys run **Full Deck GIF**, the screen saver registers for host screen saver events and shows its picture through the host background layer with key icons cleared. If another plugin takes screen saver control (`unRegistrationScreenSaverEvent`), the screen saver stops, auto-start stays off until the plugin restarts, and the panel button still works.
- Playlist items live in their own folder, separate from the main GIF. Changing the main GIF never changes the playlist, and removing playlist items never deletes the main GIF.
- You can keep editing the playlist while the screen saver runs: removing the item that is on screen moves straight to the next item, and moving items keeps the current picture playing without resetting its countdown. Adding files to a running screen saver takes effect on the next loop.
- If a single item is in the playlist, the loop still reloads it every interval. A still image does not animate between intervals.

## Settings

**Single GIF tab**

| Setting | What it does |
| --- | --- |
| **Speed** | 0.5×, 0.75×, 1× (original), 1.25×, 1.5× or 2×. Applies without re-uploading the GIF. GIF items in the screen saver use the same speed. |
| **Playback** | Pause / Resume from the panel. Pressing any GIF key on the deck starts the screen saver when it is off and the playlist has a usable item; with an empty playlist it toggles pause/resume. Pause is disabled while the screen saver runs. |
| **Picture fit** | **Fill deck** scales the picture to cover the whole panel and crops overflow (default). **Fit whole GIF / image** keeps the full frame and adds black bars. Applies to GIFs and still images. |
| **Match the gaps between keys** | On by default. Places the picture on a virtual panel of 144 px keys with 56 px spaces (the CN001's ~13.5 mm keys and ~5.25 mm gaps), so straight lines stay aligned across keys. Turn it off for a gapless 5 × 3 mosaic: edges line up at key borders, but the physical gaps make lines step slightly. Applies to GIFs and still images. |

**Screensaver tab**

| Setting | What it does |
| --- | --- |
| **Change every** | Time each playlist item stays on the deck: 30 seconds, 1 minute (default), 2 minutes or 5 minutes. The interval restarts when an item appears and when you change it during a running screen saver. |
| **Start automatically when idle** | On by default. Starts the screen saver after the idle time when the playlist has a usable file, at least one **Full Deck GIF** key is present, the plugin is ready and nothing is uploading. |
| **Idle time** | 1–5 minutes, default 2. Deck and panel activity restarts the countdown. |
| **Start / Stop screensaver** | Starts the playlist loop, or stops it at once and goes back to the main GIF. |
| **Playlist ↑ / ↓ / ✕** | Reorder or remove items. Removing the current item shows the next one immediately; removing the last item stops the screen saver and returns to the main GIF. |

All Full Deck GIF keys share the same main GIF, playlist, options, layout and timers.

## Limits and behavior

- **Main GIF**: 32 MB maximum, 2048 × 2048 pixels maximum, 240 frames maximum, also capped by total pixel work and a 160 MB rendered-tile cache. Very long or very complex GIFs can be rejected with a message instead of using too much memory.
- **Screen saver playlist**: up to **200 items**. Each GIF follows the same limits as the main GIF (32 MB, 2048 × 2048, 240 frames). Each PNG or JPEG can be up to **32 MB** and **2048 × 2048 pixels**; larger pixel sizes are rejected from the file header before decoding.
- **File checks**: a playlist file must be a real GIF, PNG or JPEG (checked from its bytes). Duplicate files (same content) are rejected. A file that cannot be decoded or rendered is skipped with a message and never enters the playlist; a preflight build checks each file before it is saved into the playlist. The preflight build includes the full-panel background image, so the cache check matches partial-coverage playback and a saved item cannot fail later because of it.
- **Item timing**: each item gets its full interval after it has been prepared and shown. GIF frames animate during that turn; still images stay on screen without repaint traffic. When the interval ends, the next item loads; after the last item the loop wraps to the first.
- **Pressing keys while the screen saver runs**: any deck key press (any action, any key) is counted. The first press keeps the screen saver on, re-sends the current screen and sets `pressCount: 1`; the second separate press (at least 250 ms after the first) stops the screen saver, saves `running: false` and rebuilds the main GIF. A 250 ms window counts host `stopBackground`, `keyUpCord` and `keyUp` signals from one physical press as one press. A deck key that starts the screen saver locks out a quick second count for 350 ms and already counts as the first press. The panel **Stop screensaver** button, a main GIF upload and **Use demo** stop at once. Stop, the stopping key presses, a main GIF upload and **Use demo** all clear the saved running flag.
- **Automatic start limits**: auto-start waits until the playlist has at least one readable file, at least one **Full Deck GIF** key is on the deck, and no upload or file check is running. It runs only while the plugin is ready or showing an error. After the screen saver stops, the idle countdown starts again. An aborted or timed-out upload also arms the idle timer again. If the host sends `unRegistrationScreenSaverEvent` (another plugin took screen saver control), the screen saver stops and auto-start stays off until the plugin restarts; the panel **Start screensaver** button and a deck key still work.
- **Full-deck screen saver background**: when fewer than 15 keys run **Full Deck GIF**, a running screen saver builds one 944 × 544 PNG for the 5 × 3 panel on a black background (using the same gap-aware layout as the keys) and sends it with `setBackground` (`clearIcon: true`) at most every 50 ms. GIF Deck keys also receive their own 144 × 144 tiles after each background frame. On stop, `stopBackground` is sent for each device that received a background. With all 15 keys filled, no registration or background is sent and the existing tile mode is used; saver frames are built without panel images to save memory. If coverage becomes partial while the screen saver runs, the current item is rebuilt with panel images and the background starts. The side info screen (column 5) never gets images or commands.
- **Restart behavior**: if the screen saver was running when the plugin stopped, it resumes on the next plugin start from the first playlist item that still exists on disk. If the main GIF upload was in progress when the plugin stopped, only fully saved uploads are kept. Auto-start is available again after a restart.
- **Missing or broken files**: if a playlist file is missing, it is skipped. If none of the playlist files can be read, the screen saver stops and the main GIF plays with a note in the panel. If a file fails to render during playback, that item is removed from the playlist and the next item loads; if none remain, the screen saver stops.
- **A delay of 0 or 0.01 s** in a GIF is treated as 0.1 s, as browsers do. The shortest rendered frame delay is 33 ms.
- **Decoding rules**: GIF decoding follows disposal rules (restore to background clears to black, restore to previous restores the previous canvas). Transparent pixels and letterbox bars render as black. PNG (including RGBA/alpha and RGB) and JPEG images are decoded to RGBA locally.
- **Key tiles** are rendered at the size the app reports for keys, clamped to 48–192 px, defaulting to 144 × 144 px. The full-deck background is composed at the matching panel size (944 × 544 px at 144 px tiles). This release is tuned for the CN001's 5 × 3 keypad.
- If a key is removed or the layer changes, the remaining keys keep playing; with no GIF Deck keys visible, playback and the screen saver timer pause until keys return.
- If the saved main GIF file is missing, the demo plays and the panel shows a note.
- Plugin log: `plugin/log/plugin.log` inside the installed plugin folder (rotates at 2 MB, at most one old file).

## How it works

- `plugin/index.js` is a single bundled Node.js 20 script with no runtime npm dependencies. It connects to Stream Controller's local WebSocket (the SDK plugin protocol), registers as `com.freebuff.streamdock.gifdeck`, and tracks only Keypad actions whose UUID is `com.freebuff.streamdock.gifdeck.tile`.
- The main GIF and GIF playlist items are decoded with the bundled MIT-licensed `omggif` decoder, composited frame by frame, and cut directly into 15 PNG tiles per frame with bilinear sampling. One timer drives `setImage` for all keys, so the frame stays synchronized across the deck.
- PNG and JPEG playlist images are decoded with the bundled `pngjs` (MIT) and `jpeg-js` (BSD-3-Clause) libraries, then laid out with the same gap-aware panel sampler as GIF frames to produce one still tileset (15 keys). The libraries are bundled into `plugin/index.js`; end users install nothing extra.
- The screen saver is a separate playback state in the backend. When it is active, a second timer (`intervalSec`, default 60 s) advances the playlist index and rebuilds tiles for the next item. Saver frames also carry a composed `panelImage` PNG (from the GIF and still-image engines) only when coverage is partial; that image is sent to the host background layer with `registrationScreenSaverEvent` and `setBackground` (`clearIcon: true`), and GIF Deck keys still get `setImage` tiles afterwards. Playlist upload preflight builds with `panelImage: true` so its cache check matches the largest playback build. Keypress stop logic counts `stopBackground` / `keyUpCord` / `keyUp` wake signals with a 250 ms dedupe window and stops on the second press. Host `unRegistrationScreenSaverEvent` stops the screen saver and disables auto-start (shown as blocked in the panel) for the rest of the run. The main GIF stays saved the whole time and returns when the screen saver stops.
- An idle timer in the backend starts the screen saver when `autoStart` is on and no activity has happened for `idleMinutes` (1–5, default 2). It is armed only when the playlist has a playable file, at least one keypad instance is present, the phase is ready or error, and nothing is uploading. Deck key events (`keyUp`, `keyDown`, `keyUpCord`, `keyDownCord`), host `stopBackground` while off, uploads, playlist changes, key appear/remove, system wake, unlock and any panel request except `getStatus` reset it. An aborted upload re-arms it.
- The settings panel (`propertyInspector/`) is plain HTML/CSS/JS with two tabs. It talks to the backend with `sendToPlugin` / `sendToPropertyInspector` and uploads files in 48 KB base64 chunks with acknowledgements. `uploadStart` carries a `target` (`main` or `playlist`). Playlist commands are `startScreensaver`, `stopScreensaver`, `setSaverOptions` (`intervalSec`, `idleMinutes`, `autoStart`), `removeSaverItem` and `moveSaverItem`; the panel refreshes its status and countdown once per second. Replies use the action-instance context that the host sends in `propertyInspectorDidAppear`; the PI's own UUID is only a fallback for hosts that never send that event.
- State is saved in Stream Controller global settings and mirrored to `state.json` (state version 3) in `%APPDATA%\HotSpot\StreamDock\pluginData\com.freebuff.streamdock.gifdeck` (Windows) or `~/Library/Application Support/HotSpot/StreamDock/pluginData/com.freebuff.streamdock.gifdeck` (macOS). The active main GIF is kept in `gifs/`; playlist files are kept in `media/` as `<content-hash>.<gif|png|jpg>`. Old main uploads and removed playlist files are pruned automatically. Version 1 and version 2 state files load and upgrade automatically; new idle fields default to `autoStart: true` and `idleMinutes: 2`.
- Self-test hooks: the environment variable `GIFDECK_TEST_SAVER_MS` (≥ 200 ms) overrides the screen saver interval, and `GIFDECK_TEST_IDLE_MS` (≥ 100 ms) overrides the idle timeout in the backend so the mock-host self-test can exercise the loops quickly. Saved values in `state.json` stay at the real 30/60/120/300 seconds and 1–5 minutes; normal users never set these variables.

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
node tools/selftest.js           # 1406 checks with a mock Stream Controller host
```

- `python tools/build.py --refresh-assets` regenerates the artwork first.
- `bun run build` and `bun run test` are shortcuts for the same commands.
- End users do not need Bun, Python or `node_modules`; the plugin is bundled on its own (about 232 KB, including `omggif`, `pngjs` and `jpeg-js`).

## Verification status

Checked for this release:

- Build validation: manifest paths, demo GIF signature, 15 splash tiles, scene contains exactly 15 Keypad actions for `0,0`…`4,2` (no info slots), and the release ZIP has the plugin folder, manifest, backend, settings panel, scene and no logs.
- `node tools/selftest.js`: **1406 checks in 26 steps, all passing**:
  - PNG encoder round-trip (signature, chunk CRCs, pixel data).
  - GIF engine: delay normalization, speed scaling, disposal 2 and 3, transparent pixels → black, 5 × 3 geometry, 15 tiles per frame, cancellation, and the optional full-panel image (944 × 544 PNG data URL with the tiles in place and black gaps; cache size includes it; normal builds skip it).
  - Image engine: media format detection, PNG decode, JPEG decode, rejection of empty/corrupt/non-image files, byte and dimension limits, one-frame tilesets, fit/fill layout, and the optional full-panel image for still frames.
  - Property Inspector client (the real `pi.js` loaded in a Node VM with a stub DOM): upload error handling, aborted upload handling, upload id matching, demo lock release; plus the new auto-start controls show saved values, send `setSaverOptions` for `autoStart` / `idleMinutes`, disable the idle time when auto-start is off, hide the idle countdown, show that auto-start is off until restart after unregistration, and show "Press any deck key twice to stop" / "…once more to stop" correctly.
  - Bundled plugin against a local mock host: register + demo prepared, 15 unique 144 × 144 tiles on 15 keys, zero images to info contexts, synchronized animation, key press pause/resume with an empty playlist, speed change, fit/gaps rebuilds, upload rejection and chunked upload flows, playlist upload of GIF, PNG and JPEG, rejection of bad/oversized/duplicate files, interval validation and persistence, reorder/remove and media cleanup.
  - New screen saver behavior: `setSaverOptions` validates idle minutes (1–5) and the auto-start switch and persists them; with a playlist, the idle timer arms and clears when auto-start is off; a panel start stops the idle timer and, while 15 of 15 keys are filled, sends **no** `registrationScreenSaverEvent`, **no** `setBackground` and uses tile mode; a first deck `keyUp` leaves the screen saver on with `pressCount: 1` and persists `running: true`; a `keyUpCord` inside 250 ms is ignored; a second `keyUpCord` after the window stops the screen saver, restores the main GIF, paints 15 tiles, saves `running: false`, re-arms the idle timer and stays off past one saver interval. An aborted main upload (panel close) re-arms the idle timer and leaves auto-start unblocked.
  - Partial coverage: with one GIF Deck key, a panel start registers `registrationScreenSaverEvent` for the deck device and sends `setBackground` with a 944 × 544 PNG and `clearIcon: true`, still overlays 144 × 144 tiles on the GIF Deck key, sends several different background frames while the GIF animates, and sends no `stopBackground` command while active. A host `stopBackground` wake event counts as press 1, re-sends the background and does not stop; a duplicate `keyUpCord` is ignored; a later `keyUpCord` stops, sends `stopBackground` to the deck device with `clearIcon: true`, repaints the key and sends no more background frames. A deck `keyUp` starts the screen saver with `pressCount: 1`; one more press after the start lock stops it.
  - Idle auto-start: with the test idle override, key `keyUpCord` activity resets the countdown (still off after more than the override since key appear); with no activity the screen saver starts itself, sends the background and registration, and has `pressCount: 0`; two `keyUpCord` / `stopBackground` presses stop it and send `stopBackground`; it auto-starts again; `unRegistrationScreenSaverEvent` stops it, clears the background, disarms the idle timer and marks auto-start as blocked, no auto-start or background frame happens past the idle time, and the panel **Start screensaver** / **Stop screensaver** buttons still work while auto-start stays blocked.
  - Upgrade and limits: version 1 and version 2 state files load with saved GIF/options/playlist and upgrade to version 3 on disk and in app settings with default `autoStart: true`, `idleMinutes: 2`; a seeded 200-item playlist keeps all files and rejects a 201st playlist upload while a main GIF upload is still accepted.
  - Property Inspector routing against the real-app rules (active action-instance context only), panel close/abort/reopen flows.
- Settings panel visual check: **not repeated for 1.2.0**. The new auto-start switch, idle time select and stop hints were checked through the Node VM panel test above and through backend status flows, but the updated panel was not opened in a browser for this release. The 1.1.0 panel had passed a Chromium check in the previous release.
- `preview/device-preview.png` was composed from the plugin engine's real tiles for frame 0 of the demo GIF.

Not checked here:

- Loading this plugin inside the real Stream Controller process and playing it on physical CN001 hardware (the running app was left untouched, and nothing was installed into AppData).
- Real-host behavior of `registrationScreenSaverEvent`, `setBackground`, `stopBackground`, `unRegistrationScreenSaverEvent`, `keyUpCord`, `keyDownCord` and host `stopBackground` events, including how the CN001 and the app draw an animated full-deck background and whether they keep or clear key icons. The mock host checks message shape and order only.
- Importing `GIF Deck.streamDockProfile` through the app's Scenes dialog, and physical key presses on the deck.
- A full 60-second screen saver turn or a real 1–5 minute idle wait in real time, overnight looping and a near-200-item playlist on hardware. Those timers are covered by tests with `GIFDECK_TEST_SAVER_MS` and `GIFDECK_TEST_IDLE_MS`.
- macOS. The code uses the macOS paths, but only Windows was exercised.

If something differs on your deck (for example the screen saver fills only part of the panel, the app ignores background events, or a single deck press stops the screen saver instead of two), check `plugin/log/plugin.log` and the hints in the panel. A real-app report with the log would help fix host-specific behavior.

## License

MIT © 2026 MeltdownCore. GIF decoding uses [omggif](https://github.com/deanm/omggif) by Dean McNamee (MIT); PNG decoding uses [pngjs](https://github.com/pngjs/pngjs) (MIT); JPEG decoding uses [jpeg-js](https://github.com/jpeg-js/jpeg-js) by Eugene Ware (BSD-3-Clause). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
