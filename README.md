# GIF Deck

A free Stream Dock / Stream Controller plugin that plays **one animated GIF** — or a **looping screen saver playlist of GIFs, PNGs and JPGs** — across all 15 keys (5 × 3) of the Soomfon Stream Deck **XF-CN001_2E0B Black**, and never touches the side info screen on the right. You only need **one** **Full Deck GIF** key: when the idle time passes, the deck switches to the installer-added **GIF Deck Screensaver** scene, which fills all 15 keys without deleting your actions, and a **double-click** on any deck key stops it and returns to the scene and page you were on. The screen saver returns when the deck has been idle for the set time (1–5 minutes). If the screensaver scene is not installed, double-click a **Full Deck GIF** key to stop it.

> **Updating from 1.2.2 or older?** Close Stream Controller, run `Install-GIF-Deck.bat` from the release page (Windows) or `install.bat` in a source checkout, then start Stream Controller again. The installer updates the plugin and adds the 15-key **GIF Deck Screensaver** scene itself, so you do not need the *Install Profiles* prompt. Importing a `GIF Deck Screensaver.streamDockProfile` file only creates a normal scene; it does not install the plugin update. See *Install* and *Troubleshooting the update*.

![GIF Deck device preview](preview/device-preview.png)

The preview above is built from the plugin's own rendered tiles for the bundled demo GIF.

## Features

- **Full deck coverage**: one picture is split into 15 live keys. The 3 view-only info slots on the right (column 5) are ignored by design; the plugin sends no images or commands to them.
- **Screen saver playlist**: add up to 200 GIFs, PNGs and JPGs and let the deck rotate through them. Every item fills the whole deck for 30 seconds, 1 minute (default), 2 minutes or 5 minutes. GIFs loop inside their turn; still images stay still.
- **One-key full-deck screen saver**: add one **Full Deck GIF** key. When the screen saver starts (panel button or idle time), the plugin asks Stream Controller to switch to the **GIF Deck Screensaver** scene, which has **Full Deck GIF** on all 15 keys. The installer adds this scene while Stream Controller is closed. Stream Controller remembers the scene and page you were on, so no action is deleted. When the screen saver stops, it returns to that scene and page. With all 15 keys already filled, tile mode is used and no scene switch happens.
- **Double-click stop**: double-click (tap twice) any deck key to stop the screen saver and return to your previous scene and page. A click only counts as the first half of a double-click for 700 ms, so a single click never stops it. A deck key click that starts the screen saver does not count as the first click; every stop needs a full double-click. The panel **Stop screensaver** button, a main GIF upload and **Use demo** still stop it at once.
- **Idle auto-start and return**: the screen saver starts by itself after 1–5 minutes without deck use (default 2 minutes). After a double-click stop, the idle countdown starts again, and the screen saver returns when the deck has been idle for the set time. Auto-start can be switched off in the Screensaver tab. Panel status polling does not count as activity.
- **Free and local**: decoding and rendering run on your PC with the Node.js runtime already inside Stream Controller. No account, no cloud, no tracking.
- **Proper GIF playback**: disposal methods, transparency, frame delays, looping and speed control are handled by the plugin, not by one stretched icon.
- **Key-gap aware**: the picture is laid out on a virtual 5 × 3 panel that matches the CN001 key pitch, so lines and circles continue across the gaps between keys. The same layout is used for GIF frames and still images.
- **Two-tab control panel**: **Single GIF** for the main GIF and playback, **Screensaver** for the playlist, interval, start/stop, auto-start and idle time, countdown and live status. When the playlist is empty, pressing any GIF key pauses or resumes the main GIF as before.
- **Remembers everything**: the main GIF, options, playlist, interval, auto-start switch, idle time and running state survive app and PC restarts. A bundled demo animation plays right after install.
- **Included scene and installed screensaver scene**: the optional scene file (`release/GIF Deck.streamDockProfile`, release download `GIF-Deck.streamDockProfile`) assigns the action to all 15 keys for the main GIF. The plugin also ships the 15-key **GIF Deck Screensaver** scene (`GIF Deck Screensaver.streamDockProfile` inside the plugin folder). Since 1.3.0, `Install-GIF-Deck.bat` and `install.bat` add that scene to Stream Controller while the app is closed, so the one-key screen saver works without the *Install Profiles* prompt. The screensaver scene is not published as a separate release file; running a `.streamDockProfile` file only imports a normal scene. Importing the main scene and the live scene switch were not exercised in the live app yet; see *Verification status*.

## Requirements

| Item | Requirement |
| --- | --- |
| Device | Soomfon Stream Deck XF-CN001_2E0B Black (5 × 3 LCD keys + side info screen) |
| App | Stream Controller 3.10.188.226 or newer (built for the app version installed here, 3.10.206.1103) |
| OS | Windows 10+ or macOS 11+ with SDK version 3 / Node.js 20 plugin support |

## Install

### Option A — Windows one-step installer (release download)

1. On the [latest release](https://github.com/MeltdownCore/streamdock-gif-deck/releases/latest), download **`Install-GIF-Deck.bat`** and double-click it. It needs no separate ZIP: it downloads the pinned `GIF-Deck-Plugin.zip` for its version, or uses a `GIF-Deck-Plugin.zip` placed next to it. If Windows asks for confirmation, choose **Run**.
2. The installer waits until Stream Controller is fully closed (including the tray icon). Quit the app when it asks, then press any key in the installer window.
3. It checks the package version, replaces `%APPDATA%\HotSpot\StreamDock\plugins\com.freebuff.streamdock.gifdeck.sdPlugin`, and keeps your saved GIF, settings and playlist. It also adds the 15-key **GIF Deck Screensaver** scene to `%APPDATA%\HotSpot\StreamDock\profiles` as a scene installed by this plugin. Your own scenes are not changed or deleted. Running the installer again updates that same scene in place.
4. Start Stream Controller again. The screensaver scene is already added, so the one-key screen saver can switch to it. If Stream Controller still asks **“Plugin GIF Deck contains one or more preconfigured profiles. Do you want to install these profiles on your device?”**, click **Install Profiles** (not required in a normal install; it is harmless).
5. If you imported **GIF Deck Screensaver** from a `.streamDockProfile` file before, delete that normal scene in Stream Controller. It is not the plugin's screensaver scene.

**Upgrading from 1.2.2 or older:** close Stream Controller, run `Install-GIF-Deck.bat` (or `install.bat` in a source checkout), then start Stream Controller. Check that the installed `manifest.json` says `"Version": "1.3.0"` and that `plugin/log/plugin.log` starts with `Starting GIF Deck 1.3.0`. Importing a `.streamDockProfile` file only creates a normal scene; it does not install the plugin update or the screensaver scene.

### Option B — installer in a source checkout

1. Download or clone this repository (or the full source ZIP). Quit Stream Controller completely, including the tray icon.
2. Double-click `install.bat` in the project folder. It installs the built plugin from `release\GIF-Deck-Plugin.zip` into `%APPDATA%\HotSpot\StreamDock\plugins\com.freebuff.streamdock.gifdeck.sdPlugin`, refuses to run while Stream Controller is open, checks the package version first, and adds the 15-key **GIF Deck Screensaver** scene to `%APPDATA%\HotSpot\StreamDock\profiles`.
3. Start Stream Controller again. The screensaver scene is already added; if Stream Controller still asks, click **Install Profiles** (see step 4 above).

macOS: quit Stream Controller, double-click `install-mac.command` (installs to `~/Library/Application Support/HotSpot/StreamDock/plugins`), start Stream Controller and click **Install Profiles** when asked; on macOS the scene is added by that prompt. If macOS refuses to run the script, run `chmod +x install-mac.command` once in Terminal.

### Option C — manual install or update

1. Quit Stream Controller completely.
2. Download `GIF-Deck-Plugin.zip` from the [latest release](https://github.com/MeltdownCore/streamdock-gif-deck/releases/latest) (or use `release/GIF-Deck-Plugin.zip` in this repository) and extract it into the app's plugins folder:
   - Windows: `%APPDATA%\HotSpot\StreamDock\plugins`
   - macOS: `~/Library/Application Support/HotSpot/StreamDock/plugins`
   - The result must be a folder named `com.freebuff.streamdock.gifdeck.sdPlugin` that contains `manifest.json` and `GIF Deck Screensaver.streamDockProfile`. Replace the old folder completely.
3. Add the screensaver scene by hand, or let Stream Controller add it. Hand install: with Stream Controller closed, run this in PowerShell (adjust the plugin path if needed):
   `powershell -NoProfile -ExecutionPolicy Bypass -File "$env:APPDATA\HotSpot\StreamDock\plugins\com.freebuff.streamdock.gifdeck.sdPlugin\extras\Install-Screensaver-Profile.ps1" -ProfileFile "$env:APPDATA\HotSpot\StreamDock\plugins\com.freebuff.streamdock.gifdeck.sdPlugin\GIF Deck Screensaver.streamDockProfile"`
   Then start Stream Controller. Alternatively, start Stream Controller and click **Install Profiles** when it asks about the plugin's preconfigured profiles.

Choosing **Cancel** on the prompt, without running the script, leaves the screensaver scene out. The screen saver then still works on your **Full Deck GIF** keys only, and the panel shows that the GIF Deck Screensaver scene is not installed. To add it later, quit Stream Controller, run the installer (or replace the plugin folder) once more, and restart the app.

### Use one key (recommended)

1. Drag **Full Deck GIF** onto **one** key, for example the center key, or import the scene below if you want the main GIF on all 15 keys.
2. Select that key and open its settings panel. On the **Single GIF** tab, upload your main GIF. A single key shows only its part of the main GIF; the whole picture is shown on all 15 keys when the screen saver starts.
3. On the **Screensaver** tab, add GIFs or images to the playlist, then choose **Start screensaver** or wait for the idle auto-start. Stream Controller switches to the **GIF Deck Screensaver** scene: all 15 keys show the screen saver. Your own actions are not deleted.
4. **Double-click** (tap twice) any deck key to stop the screen saver. Stream Controller returns to the scene and page you were on, and your one **Full Deck GIF** key shows the main GIF again. The idle countdown starts again; after the set idle time (1–5 minutes) the screen saver returns by itself.
5. If the deck is already fully covered (all 15 keys run **Full Deck GIF**), the screen saver uses those keys directly and does not switch scenes.

### Optional: fill the 15 keys for the main GIF

**Fast way — import the bundled scene (not exercised in the live app here):**

1. In Stream Controller open **Settings → Scenes**, choose **Import Scene**, and pick the scene file: `GIF-Deck.streamDockProfile` from the release download, `release/GIF Deck.streamDockProfile` from this repository, or `extras/GIF Deck.streamDockProfile` inside the installed plugin. These are the same scene; GitHub replaces the space in the release asset name with a hyphen.
2. Switch to the imported **GIF Deck** scene. The scene file assigns **Full Deck GIF** to all 15 keys (`0,0`…`4,2`) and contains no info-screen widgets or other actions.
3. This import path was not run inside the live app for this release. If the scene does not import as expected, use the manual way below.

**Manual way:** drag **Full Deck GIF** onto each of the 15 keys. The settings panel tracks coverage (`n / 15 keys ready`) and tells you how many keys are still empty. The info column is never tracked, even if the app reports it.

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
- While the screen saver is on, the banner shows the current item, a countdown to the next change, and the coverage state: **filling all 15 keys…**, **all 15 keys covered**, or **GIF Deck Screensaver scene is not installed; only GIF Deck keys show the screensaver**. **Double-click any deck key to stop the screen saver; Stream Controller then returns to your previous scene and page and the main GIF.** If the screensaver scene is not installed, only your **Full Deck GIF** keys reach the plugin, so double-click one of those keys. A single click does not stop it. Two clicks within 700 ms count as a double-click. Host `stopBackground`, `keyUpCord` and `keyUp` signals from one physical click are merged into one click. A deck key click that starts the screen saver does not count as a stop click; deck, panel and idle starts all need a full double-click. The **Stop screensaver** button stops at once from the panel. Uploading a new main GIF or pressing **Use demo** also stops it.
- When not all 15 keys run **Full Deck GIF**, the screen saver asks Stream Controller to switch to the **GIF Deck Screensaver** scene and registers for host screen saver events with the active key context. If the host does not switch within 1.5 seconds (for example the scene is not installed), the panel shows that the scene is not installed and the screen saver stays on the **Full Deck GIF** keys only. If another plugin takes screen saver control (`unRegistrationScreenSaverEvent`), the screen saver stops, the previous scene and page are restored, auto-start stays off until the plugin restarts, and the panel button still works.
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
- **File checks**: a playlist file must be a real GIF, PNG or JPEG (checked from its bytes). Duplicate files (same content) are rejected. A file that cannot be decoded or rendered is skipped with a message and never enters the playlist; a preflight build checks each file before it is saved into the playlist, so a saved item cannot fail later because of it.
- **Item timing**: each item gets its full interval after it has been prepared and shown. GIF frames animate during that turn; still images stay on screen without repaint traffic. When the interval ends, the next item loads; after the last item the loop wraps to the first.
- **Pressing keys while the screen saver runs**: presses on the screensaver keys are counted. The first press keeps the screen saver on and sets `pressCount: 1`; a second press of the same signal kind within **700 ms** stops the screen saver, saves `running: false` and rebuilds the main GIF. After 700 ms, `pressCount` returns to 0, so two presses far apart do not stop it. A 120 ms window counts different host signals from one physical press (`stopBackground`, `keyUpCord`, `keyUp`) as one press. A deck key press that starts the screen saver does not count as a stop press; the other host signals from that same press (`keyUpCord`, `stopBackground`) are merged into it and do not count either. Deck, panel and idle starts all need a fresh double-click. Without the screensaver scene, only the **Full Deck GIF** keys show the screen saver and can stop it. The panel **Stop screensaver** button, a main GIF upload and **Use demo** stop at once. Stop, the stopping key presses, a main GIF upload and **Use demo** all clear the saved running flag.
- **Automatic start limits**: auto-start waits until the playlist has at least one readable file, at least one **Full Deck GIF** key is on the deck, and no upload or file check is running. It runs only while the plugin is ready or showing an error. After the screen saver stops, the idle countdown starts again. An aborted or timed-out upload also arms the idle timer again. If the host sends `unRegistrationScreenSaverEvent` (another plugin took screen saver control), the screen saver stops and auto-start stays off until the plugin restarts; the panel **Start screensaver** button and a deck key still work.
- **Screensaver scene switch**: when fewer than 15 keys run **Full Deck GIF**, a running screen saver sends `switchToProfile` with the profile name **GIF Deck Screensaver** for the deck device. Stream Controller saves the current scene and page, then switches to the 15-key **GIF Deck Screensaver** scene; the plugin paints the 15 keys. The switch is detected when new keys appear, and the state is shown as **active**. The scene lives in `%APPDATA%\HotSpot\StreamDock\profiles\<id>.sdProfile` on Windows (`~/Library/Application Support/HotSpot/StreamDock/profiles` on macOS). `Install-GIF-Deck.bat` and `install.bat` add it while Stream Controller is closed: they install `GIF Deck Screensaver.streamDockProfile` (inside the plugin folder, matching `Profiles[0].Name` in `manifest.json`, `DeviceType: 2`, `AutoInstall: true`) as a scene whose manifest has `Name` and `PreconfiguredName` = **GIF Deck Screensaver**, `InstalledByPluginUUID` = `com.freebuff.streamdock.gifdeck`, `ReadOnly: false`, `SceneVersion: 1`, `Pages.Current` and `Pages.Pages` = the scene folder name, and 15 **Full Deck GIF** keys for `0,0`…`4,2` (device `CN001V3Device`, model `20GBA9901`; serial number copied from `StreamDockConfig.ini` when present). Stream Controller recognises a plugin-installed scene by `InstalledByPluginUUID` and `PreconfiguredName`, which is why the old *Install Profiles* prompt is no longer needed on Windows. The installer finds an existing scene with those two markers and updates it in place; it never changes or deletes other scenes. The screensaver scene has no standalone download in `release/`. With all 15 keys filled, tile mode is used and no scene switch is sent. If the host does not switch within 1.5 s, the state becomes **unavailable**, a warning is written to the log, and the screen saver keeps painting the **Full Deck GIF** keys. If the switch arrives late, it is still detected and restored on stop. On stop, the plugin sends `switchToProfile` with an empty profile name; Stream Controller then returns to the scene and page it saved before the switch. The plugin sends this restore again every 700 ms (up to 3 times) until the user's original keys come back. If the restore is still active at shutdown, the plugin sends it again and flushes the socket before exit. The side info screen (column 5) never gets images or commands.
- **Restart behavior**: if the screen saver was running when the plugin stopped, it resumes on the next plugin start from the first playlist item that still exists on disk. If the plugin shuts down cleanly while its takeover profile is active, it asks the host to restore the user profile before closing. If the app ends without that restore, the saved profile state may be lost; select your own profile again in Stream Controller if the deck stays on the **GIF Deck Screensaver** profile. If the main GIF upload was in progress when the plugin stopped, only fully saved uploads are kept. Auto-start is available again after a restart.
- **Missing or broken files**: if a playlist file is missing, it is skipped. If none of the playlist files can be read, the screen saver stops and the main GIF plays with a note in the panel. If a file fails to render during playback, that item is removed from the playlist and the next item loads; if none remain, the screen saver stops.
- **A delay of 0 or 0.01 s** in a GIF is treated as 0.1 s, as browsers do. The shortest rendered frame delay is 33 ms.
- **Decoding rules**: GIF decoding follows disposal rules (restore to background clears to black, restore to previous restores the previous canvas). Transparent pixels and letterbox bars render as black. PNG (including RGBA/alpha and RGB) and JPEG images are decoded to RGBA locally.
- **Key tiles** are rendered at the size the app reports for keys, clamped to 48–192 px, defaulting to 144 × 144 px. This release is tuned for the CN001's 5 × 3 keypad.
- If a key is removed or the layer changes, the remaining keys keep playing; with no GIF Deck keys visible, playback and the screen saver timer pause until keys return.
- If the saved main GIF file is missing, the demo plays and the panel shows a note.
- Plugin log: `plugin/log/plugin.log` inside the installed plugin folder (rotates at 2 MB, at most one old file). Static files and the log folder are found from the running script path, so the plugin works from any install folder.

## Troubleshooting the update

- **The deck behaves like the old version.** Check `<plugins>\com.freebuff.streamdock.gifdeck.sdPlugin\manifest.json` (`"Version": "1.3.0"`) and the first line of `plugin/log/plugin.log` (`Starting GIF Deck 1.3.0`). If it says an older version, the plugin update did not get installed. Run `Install-GIF-Deck.bat` or `install.bat`; it replaces the plugin folder and keeps your GIFs, settings and playlist.
- **Running `GIF Deck Screensaver.streamDockProfile` made a new scene.** That file is a normal scene file. Stream Controller imports it as a regular user scene, not as a plugin-installed scene. Delete that scene after installing 1.3.0 with the installer; the install adds its own **GIF Deck Screensaver** scene, which lives inside the plugin folder and is not a separate release download.
- **No Install Profiles prompt.** Since 1.3.0 this is normal on Windows: the installer adds the screensaver scene itself while Stream Controller is closed. To check, look for a folder in `%APPDATA%\HotSpot\StreamDock\profiles` whose `manifest.json` has `"InstalledByPluginUUID": "com.freebuff.streamdock.gifdeck"` and `"PreconfiguredName": "GIF Deck Screensaver"`. On macOS, click **Install Profiles** when Stream Controller asks; **Cancel** skips the scene for that run.
- **The saver times out and the panel says the scene is not installed.** Quit Stream Controller completely (including the tray icon), run `Install-GIF-Deck.bat` again (it prints `Installed screensaver scene` or `already installed`), then start Stream Controller. If the installer prints `[WARN] Could not install the GIF Deck Screensaver scene`, check that the `profiles` folder under `%APPDATA%\HotSpot\StreamDock` is writable.
- **The scene or page does not come back after stopping.** A double-click sends one `switchToProfile` restore; Stream Controller returns to the scene and page it saved before the switch. Retries continue for up to 3 times (700 ms apart) while the screensaver keys stay on the deck. If the deck stays on **GIF Deck Screensaver**, select your scene again in Stream Controller; this can happen if Stream Controller was closed while the screen saver was running.
- **The linked MiraBox “Screen Saver” store plugin.** It is a separate MiraBox plugin for Windows lock-screen pictures; GIF Deck does not use it and you do not need it for the one-key deck screen saver.

## How it works

- `plugin/index.js` is a single bundled Node.js 20 script with no runtime npm dependencies. It connects to Stream Controller's local WebSocket (the SDK plugin protocol), registers as `com.freebuff.streamdock.gifdeck`, and tracks only Keypad actions whose UUID is `com.freebuff.streamdock.gifdeck.tile`.
- The main GIF and GIF playlist items are decoded with the bundled MIT-licensed `omggif` decoder, composited frame by frame, and cut directly into 15 PNG tiles per frame with bilinear sampling. One timer drives `setImage` for all keys, so the frame stays synchronized across the deck.
- PNG and JPEG playlist images are decoded with the bundled `pngjs` (MIT) and `jpeg-js` (BSD-3-Clause) libraries, then laid out with the same gap-aware panel sampler as GIF frames to produce one still tileset (15 keys). The libraries are bundled into `plugin/index.js`; end users install nothing extra.
- The screen saver is a separate playback state in the backend. When it is active, a second timer (`intervalSec`, default 60 s) advances the playlist index and rebuilds tiles for the next item. With fewer than 15 own keys, the plugin sends `switchToProfile` (`context` = plugin registration UUID, `device`, `payload.profile` = `GIF Deck Screensaver`, no `page`) to the host; the host saves the current scene and page and switches to the installer-added scene. New `willAppear` contexts mark the takeover **active**, and `willDisappear` of the old keys starts the detection. On stop, `switchToProfile` with an empty `profile` makes the host return to the saved scene and page. The scene switch is SDK-shaped and matches the host's profile resolver; the host background layer (`setBackground`) is no longer used. Key-press stop logic merges different wake signals within 120 ms, counts same-source presses separately, needs two presses within 700 ms, and does not count the deck press that starts the screen saver. Host `unRegistrationScreenSaverEvent` stops the screen saver, restores the user profile, and disables auto-start (shown as blocked in the panel) for the rest of the run. The main GIF stays saved the whole time and returns when the screen saver stops.
- An idle timer in the backend starts the screen saver when `autoStart` is on and no activity has happened for `idleMinutes` (1–5, default 2). It is armed only when the playlist has a playable file, at least one keypad instance is present, the phase is ready or error, and nothing is uploading. Deck key events (`keyUp`, `keyDown`, `keyUpCord`, `keyDownCord`), host `stopBackground` while off, uploads, playlist changes, key appear/remove, system wake, unlock and any panel request except `getStatus` reset it. An aborted upload re-arms it.
- The settings panel (`propertyInspector/`) is plain HTML/CSS/JS with two tabs. It talks to the backend with `sendToPlugin` / `sendToPropertyInspector` and uploads files in 48 KB base64 chunks with acknowledgements. `uploadStart` carries a `target` (`main` or `playlist`). Playlist commands are `startScreensaver`, `stopScreensaver`, `setSaverOptions` (`intervalSec`, `idleMinutes`, `autoStart`), `removeSaverItem` and `moveSaverItem`; the panel refreshes its status and countdown once per second. Replies use the action-instance context that the host sends in `propertyInspectorDidAppear`; the PI's own UUID is only a fallback for hosts that never send that event.
- State is saved in Stream Controller global settings and mirrored to `state.json` (state version 3) in `%APPDATA%\HotSpot\StreamDock\pluginData\com.freebuff.streamdock.gifdeck` (Windows) or `~/Library/Application Support/HotSpot/StreamDock/pluginData/com.freebuff.streamdock.gifdeck` (macOS). The active main GIF is kept in `gifs/`; playlist files are kept in `media/` as `<content-hash>.<gif|png|jpg>`. Old main uploads and removed playlist files are pruned automatically. Version 1 and version 2 state files load and upgrade automatically; new idle fields default to `autoStart: true` and `idleMinutes: 2`.
- Self-test hooks: the environment variable `GIFDECK_TEST_SAVER_MS` (≥ 200 ms) overrides the screen saver interval, `GIFDECK_TEST_IDLE_MS` (≥ 100 ms) overrides the idle timeout, and `GIFDECK_TEST_TAKEOVER_MS` (≥ 50 ms) overrides the 1.5 s profile-switch wait in the backend so the mock-host self-test can exercise the loops quickly. Saved values in `state.json` stay at the real 30/60/120/300 seconds and 1–5 minutes; normal users never set these variables.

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
│  ├─ build.py                      Bundles, packages, validates, writes previews and the installer
│  ├─ install-release.bat           Template for the release installer
│  ├─ install-profile.ps1           Adds the 15-key screensaver scene while Stream Controller is closed
│  └─ selftest.js                   Unit + mock-host integration tests
├─ preview/                         README preview images
├─ release/                         Release assets: Install-GIF-Deck.bat, GIF-Deck-Plugin.zip, GIF Deck.streamDockProfile
├─ com.freebuff.streamdock.gifdeck.sdPlugin/   Built plugin folder
├─ install.bat / install-mac.command
├─ README.md, LICENSE, THIRD_PARTY_NOTICES.md
```

## Build from source

Prerequisites: Bun (bundler), Python 3.10+ with Pillow (to regenerate artwork), Node.js 20+ (to run the self-test).

```bash
bun install
python tools/make_assets.py      # optional: regenerate icons, demo.gif, preview images
python tools/build.py            # bundle, build scene + bundled profile + ZIP + installer, previews, validation
node tools/selftest.js           # 1502 checks (28 steps) with a mock Stream Controller host
```

- `python tools/build.py --refresh-assets` regenerates the artwork first.
- `bun run build` and `bun run test` are shortcuts for the same commands.
- End users do not need Bun, Python or `node_modules`; the plugin is bundled on its own (about 240 KB, including `omggif`, `pngjs` and `jpeg-js`).

## Verification status

Checked for this release:

- Build validation: manifest paths, `UUID` = `com.freebuff.streamdock.gifdeck`, `Version` = 1.3.0 (same as `package.json`), demo GIF signature, 15 splash tiles, `Profiles` entry **GIF Deck Screensaver** (`DeviceType: 2`, `ReadOnly: false`, `AutoInstall: true`), bundled profile `GIF Deck Screensaver.streamDockProfile` inside the plugin folder with 15 GIF Deck keys (`DeviceUUID: CN001V3Device`, `DeviceModel: 20GBA9901`), plugin installer script `extras/Install-Screensaver-Profile.ps1` with the `InstalledByPluginUUID`, `PreconfiguredName` and `Pages` fields, no standalone screensaver profile in `release/`, scene contains exactly 15 Keypad actions for `0,0`…`4,2` (no info slots), `release/Install-GIF-Deck.bat` has the pinned 1.3.0 ZIP URL, version check, running-app check (`findstr`), stale-local-ZIP download fallback, bundled-profile check, scene-install call and scene result note, `install.bat` has the same version, running-app/profile checks and scene-install call, `install-mac.command` explains the prompt and the return to the previous scene and page, the release ZIP has the plugin folder, manifest, backend, settings panel, scene, bundled profile, installer script and no logs, and the bundled `plugin/index.js` contains no build-machine path.
- `node tools/selftest.js`: **1502 checks in 28 steps, all passing**:
  - PNG encoder round-trip (signature, chunk CRCs, pixel data).
  - GIF engine: delay normalization, speed scaling, disposal 2 and 3, transparent pixels → black, 5 × 3 geometry, 15 tiles per frame, cancellation, and the optional full-panel image helper kept in the engine tests.
  - Image engine: media format detection, PNG decode, JPEG decode, rejection of empty/corrupt/non-image files, byte and dimension limits, one-frame tilesets, fit/fill layout.
  - Property Inspector client (the real `pi.js` loaded in a Node VM with a stub DOM): upload error handling, aborted upload handling, upload id matching, demo lock release; auto-start controls; and the stop and scene hints: **Double-click any deck key to stop**, **Click any deck key again to stop**, **Double-click the GIF Deck key to stop**, **filling all 15 keys…**, **all 15 keys covered**, **not installed**, and the reinstall/update tip when the screensaver scene is missing.
  - Bundled plugin against a local mock host: register + demo prepared, 15 unique 144 × 144 tiles on 15 keys, zero images to info contexts, synchronized animation, key press pause/resume with an empty playlist, speed change, fit/gaps rebuilds, upload rejection and chunked upload flows, playlist upload of GIF, PNG and JPEG, rejection of bad/oversized/duplicate files, interval validation and persistence, reorder/remove and media cleanup.
  - Runtime paths: the self-test starts the built plugin from a temporary copy without a plugin-root override; the plugin log is written inside that copy (`plugin/log/plugin.log`), the bundled demo loads from the copy, and the workspace bundle has no build-machine path.
  - 15/15 main run: panel start switches no profile, sends no `setBackground` and registers no host screen saver events; a single `keyUp` sets `pressCount: 1`; a different source signal 80 ms later is merged; after the 700 ms window `pressCount` returns to 0 and the screen saver stays on; a real double-click (two `keyUp` clicks 150 ms apart) stops it, restores the main GIF, paints 15 tiles, saves `running: false`, re-arms the idle timer and stays off past one saver interval.
  - One-key takeover: with one GIF Deck key on page 2 of the user's scene, panel start sends `switchToProfile` with `context` = plugin UUID, the deck device and `profile: GIF Deck Screensaver` (no page). The mock host saves the current scene and page (index 1), hides the user key and shows 15 profile keys; status shows `coverage.used: 15`, `profileTakeover: active`, `fullDeckProfile: true`; the 15 keys get 144 × 144 tiles and animate; no `setBackground` / `stopBackground` is sent; registration uses the active profile key context. A double-click 150 ms apart stops it: the plugin sends `switchToProfile` with an empty profile, the mock host restores the saved scene and page and brings the user key back, the main GIF repaints it, `running: false` is saved and the idle timer arms. A deck-click start leaves `pressCount` at 0, even when `keyUpCord` and `stopBackground` arrive 25 ms and 40 ms later for the same press, and its switch leaves `page` unset: one click within the window keeps the screen saver on, and a second click 150 ms later stops it, sends a plain restore (no `page`), and the mock host restores the recorded scene and page.
  - Missing profile fallback: with the mock host not installing the profile, the switch request times out to `profileTakeover: unavailable`, the screen saver paints the single user key, one click does not stop it and resets after 800 ms, and a double-click stops it with no restore message. After the test idle time (3 s) the screen saver returns by itself; panel Stop ends it and re-arms the idle timer.
  - Idle auto-start: with the test idle override, key `keyUpCord` activity resets the countdown; with no activity the screen saver starts itself, switches to the full-deck scene (the mock host saves page index 3), paints the 15 profile keys and has `pressCount: 0`; a double-click stops it and restores the user key on the saved page; it auto-starts again; `unRegistrationScreenSaverEvent` stops it, restores the user profile, disarms the idle timer and marks auto-start as blocked, no auto-start or takeover request happens past the idle time, and the panel **Start screensaver** / **Stop screensaver** buttons still switch and restore the profile while auto-start stays blocked.
  - Late switch, lost restore and shutdown flush: when the host applies the profile only after the 1.5 s test wait, the state first shows `unavailable` on the user key, then detects the late switch, shows 15 keys and registers with the profile key context. When the mock host drops the first restore frame, the plugin resends it after 700 ms; the user key returns, the main GIF repaints and no third restore is sent. A direct `WSClient.closeAfterFlush` check confirms that a final frame sent before closing reaches the host.
  - Upgrade and limits: version 1 and version 2 state files load with saved GIF/options/playlist and upgrade to version 3 on disk and in app settings with default `autoStart: true`, `idleMinutes: 2`; a seeded 200-item playlist keeps all files and rejects a 201st playlist upload while a main GIF upload is still accepted.
  - Property Inspector routing against the real-app rules (active action-instance context only), panel close/abort/reopen flows.
- Installer scene check (run by hand for 1.3.0): `python tools/build.py --skip-preview` built the plugin, scene, ZIP and installer; `release/Install-GIF-Deck.bat` (with the ZIP next to it) and the source-checkout `install.bat` were run under `cmd.exe` against temporary `APPDATA`/`TEMP` folders with spaces in their names and a stub `tasklist` (Stream Controller was not touched). Both copied plugin 1.3.0 and its installer script, called `extras\Install-Screensaver-Profile.ps1`, printed `Installed screensaver scene: "GIF Deck Screensaver"`, and created the scene folder with `Name` and `PreconfiguredName` = **GIF Deck Screensaver**, `InstalledByPluginUUID` = `com.freebuff.streamdock.gifdeck`, `ReadOnly: false`, `SceneVersion: 1`, `DeviceSerialNumber` from the sandbox `StreamDockConfig.ini`, `Pages.Current` = `Pages.Pages[0]` = the scene folder name, 15 **Full Deck GIF** keys, and empty `Images/` and `profiles/` folders. A sentinel user scene and a sentinel `state.json` hashed the same before and after, and the install temp folder was removed. Running the release installer a second time printed `Screensaver scene is already installed` and left one plugin scene plus the sentinel scene; `install.bat` also created the `profiles` folder when it was missing. The helper script was also run directly against a sandbox with spaces in its path: the first run installed the scene, and the second run reported `already installed` and kept the same folder.
- Settings panel visual check: **not repeated for 1.3.0**. Only hint text changed in the panel files. The updated stop and scene hints were checked through the Node VM panel test and backend status flows; the panel was not opened in a browser.
- `preview/device-preview.png` was composed from the plugin engine's real tiles for frame 0 of the demo GIF.

Verified by read-only inspection of the installed app (Stream Controller 3.10.206.1103, `Stream Controller.exe`; no app files or AppData changed):

- The manifest parser reads top-level `UUID` (or falls back to the `.sdPlugin` folder name) and the `Profiles[]` fields `Name`, `DeviceType`, `ReadOnly`, `DontAutoSwitchWhenInstalled`, `AutoInstall`.
- `installBundledPluginProfiles` reads `manifest.json`, looks in the plugin folder for `GIF Deck Screensaver.streamDockProfile`, maps `CN001V3Device` to `DeviceType: 2` using the app's device table, checks whether the profile is already installed, and shows the `PluginContainsPreconfiguredProfiles` dialog with **Install Profiles** and **Cancel** buttons. There is no silent auto-install branch in the app; that prompt is how Stream Controller itself registers the scene. A scene counts as installed by this plugin when its profile `manifest.json` has `InstalledByPluginUUID` = plugin UUID and `PreconfiguredName` = profile name (static check of `0x140314a80` / `0x1402fed80`); the app's own export code writes those two keys. Because the installer adds a scene with both keys, the app finds the profile installed and skips the prompt.
- The `switchToProfile` handler reads payload `profile` (and optional `page`), resolves the plugin from the registered `context`, requires the profile to be installed through that plugin-profile registry, saves the current scene and page, then loads the requested scene. An empty `profile` restores the saved scene and page. A normal scene imported from a `.streamDockProfile` file, even with the same **GIF Deck Screensaver** name, is not accepted, because it lacks the two plugin markers.
- Versions before 1.2.2 had no plugin installer, and the old standalone `GIF-Deck-Screensaver.streamDockProfile` download only imported a normal scene named **GIF Deck Screensaver** rather than installing the plugin profile. v1.2.2 removed that standalone release file and shipped `Install-GIF-Deck.bat`, but the manual installer never ran Stream Controller's *Install Profiles* step, so the switch failed with `plugin profile is not installed`. v1.3.0 makes the installer write the plugin-marked scene itself while Stream Controller is closed.

Not checked here:

- Installing or updating the plugin inside the real Stream Controller process, the installer writing the real AppData profiles folder, Stream Controller recognising the installer-created scene as installed, switching to it and returning to the saved scene and page, the **Install Profiles** prompt, and double-click stop on physical CN001 hardware. The real AppData was only read, never changed, and Stream Controller was not restarted for this release. The mock host checks message shape, order and saved/restored scene and page; the host functions above were checked by static inspection only.
- Real-host behavior of `registrationScreenSaverEvent`, `unRegistrationScreenSaverEvent`, `keyUpCord`, `keyDownCord`, host `stopBackground` events and key delivery on the 15-key profile.
- Importing `GIF Deck.streamDockProfile` through the app's Scenes dialog, and physical key presses on the deck.
- A clean process shutdown (SIGTERM) while the takeover profile is active. On Windows a SIGTERM kill ends the process at once, so that signal path was not exercised; the final-frame flush it uses is checked in step 23, and restore retries are checked in step 28.
- A full 60-second screen saver turn or a real 1–5 minute idle wait in real time, overnight looping and a near-200-item playlist on hardware. Those timers are covered by tests with `GIFDECK_TEST_SAVER_MS`, `GIFDECK_TEST_IDLE_MS` and `GIFDECK_TEST_TAKEOVER_MS`.
- macOS. The code uses the macOS paths, but only Windows was exercised.

If something differs on your deck (for example the screen saver fills only part of the panel, the scene is not applied, the wrong page comes back, or one click stops the screen saver instead of a double-click), first check that `manifest.json` says `1.3.0`, that `plugin/log/plugin.log` starts with `Starting GIF Deck 1.3.0`, and that the installer printed `Installed screensaver scene` or `already installed`. Then share the log, the installer output and the hints shown in the panel.

## License

MIT © 2026 MeltdownCore. GIF decoding uses [omggif](https://github.com/deanm/omggif) by Dean McNamee (MIT); PNG decoding uses [pngjs](https://github.com/pngjs/pngjs) (MIT); JPEG decoding uses [jpeg-js](https://github.com/jpeg-js/jpeg-js) by Eugene Ware (BSD-3-Clause). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
