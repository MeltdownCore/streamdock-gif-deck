#!/bin/bash
set -u

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ZIP="$SCRIPT_DIR/release/GIF-Deck-Plugin.zip"
DEST="$HOME/Library/Application Support/HotSpot/StreamDock/plugins"
PLUGIN="$DEST/com.freebuff.streamdock.gifdeck.sdPlugin"
SCENE="$PLUGIN/extras/GIF Deck.streamDockProfile"

pause() {
  read -r -p "Press Enter to close..." _ || true
}

echo "============================================================"
echo " GIF Deck - full-deck GIF plugin for Stream Controller"
echo "============================================================"
echo ""

if [ ! -f "$ZIP" ]; then
  echo "[ERROR] Plugin archive was not found:"
  echo "  $ZIP"
  echo "Keep install-mac.command in the project folder next to the release folder."
  echo ""
  pause
  exit 1
fi

if ! command -v unzip >/dev/null 2>&1 && [ ! -x /usr/bin/unzip ]; then
  echo "[ERROR] The unzip tool was not found on this Mac."
  echo ""
  pause
  exit 1
fi

mkdir -p "$DEST" || { echo "[ERROR] Could not create $DEST"; pause; exit 1; }

if [ -d "$PLUGIN" ]; then
  echo "Removing the previous installation..."
  rm -rf "$PLUGIN" || { echo "[ERROR] Could not replace the old plugin folder. Quit Stream Controller and try again."; pause; exit 1; }
fi

echo "Installing to:"
echo "  $PLUGIN"
echo ""

UNZIP_BIN="unzip"
if [ -x /usr/bin/unzip ]; then UNZIP_BIN="/usr/bin/unzip"; fi
if ! "$UNZIP_BIN" -q -o "$ZIP" -d "$DEST"; then
  echo "[ERROR] The archive could not be extracted."
  echo ""
  pause
  exit 1
fi

if [ ! -f "$PLUGIN/manifest.json" ]; then
  echo "[ERROR] Install failed: manifest.json was not found after extraction."
  echo ""
  pause
  exit 1
fi

echo "Installed successfully."
echo ""
echo "Next steps:"
echo "  1. Quit Stream Controller completely, including its menu-bar icon, then reopen it."
echo "  2. Open Settings - Scenes - Import Scene and choose:"
echo "       $SCENE"
echo "     A new scene \"GIF Deck\" will fill all 15 keys. Existing scenes are not changed."
echo "  3. Switch to the new scene and open any GIF Deck key to choose your GIF."
echo ""
pause
exit 0
