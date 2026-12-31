#!/usr/bin/env python3
"""Build the GIF Deck Stream Dock plugin, scene, bundled profile, installer, ZIP and previews.

Run from the project folder:
  python tools/build.py                 # build with existing assets
  python tools/build.py --refresh-assets  # regenerate artwork + demo.gif first
  python tools/build.py --skip-preview    # skip preview/device-preview.png
"""

from __future__ import annotations

import argparse
import json
import os
import random
import shutil
import string
import subprocess
import sys
import uuid
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "src"
ASSETS = ROOT / "assets"
TOOLS = ROOT / "tools"
PREVIEW = ROOT / "preview"
RELEASE = ROOT / "release"

PLUGIN_ID = "com.freebuff.streamdock.gifdeck"
PLUGIN_FOLDER = PLUGIN_ID + ".sdPlugin"
ACTION_UUID = "com.freebuff.streamdock.gifdeck.tile"
SCENE_NAME = "GIF Deck.streamDockProfile"
TAKEOVER_PROFILE_NAME = "GIF Deck Screensaver"
TAKEOVER_PROFILE_FILE = TAKEOVER_PROFILE_NAME + ".streamDockProfile"
PLUGIN_OUT = ROOT / PLUGIN_FOLDER
ZIP_NAME = "GIF-Deck-Plugin.zip"
INSTALLER_NAME = "Install-GIF-Deck.bat"
INSTALLER_TEMPLATE = TOOLS / "install-release.bat"
PROFILE_INSTALLER_NAME = "Install-Screensaver-Profile.ps1"
PROFILE_INSTALLER_SOURCE = TOOLS / "install-profile.ps1"
VERSION = json.loads((SRC / "manifest.json").read_text(encoding="utf-8"))["Version"]
RELEASE_URL = f"https://github.com/MeltdownCore/streamdock-gif-deck/releases/download/v{VERSION}/{ZIP_NAME}"
FIXED_ZIP_TIME = (2026, 1, 1, 0, 0, 0)


def run(cmd, cwd=ROOT):
    print("$ " + " ".join(str(c) for c in cmd))
    subprocess.run([str(c) for c in cmd], cwd=str(cwd), check=True)


def find_bun():
    candidates = []
    if os.environ.get("FREEBUFF_BUN"):
        candidates.append(os.environ["FREEBUFF_BUN"])
    found = shutil.which("bun")
    if found:
        candidates.append(found)
    home = Path.home()
    candidates += [
        home / ".bun" / "bin" / "bun.exe",
        home / ".bun" / "bin" / "bun",
    ]
    for candidate in candidates:
        p = Path(candidate)
        if p.exists():
            return str(p)
    raise SystemExit("Bun was not found. Set FREEBUFF_BUN or install Bun to bundle the plugin.")


def ensure_assets(refresh=False):
    ASSETS.mkdir(exist_ok=True)
    needed = [
        ASSETS / "plugin-icon.png", ASSETS / "category-icon.png", ASSETS / "key-icon.png",
        ASSETS / "action-icon.png", ASSETS / "tile.png", ASSETS / "demo.gif",
    ] + [ASSETS / "tiles" / f"tile-{c}-{r}.png" for r in range(3) for c in range(5)]
    missing = [p for p in needed if not p.exists()]
    if refresh or missing:
        run([sys.executable, str(TOOLS / "make_assets.py")])
    still_missing = [p for p in needed if not p.exists()]
    if still_missing:
        raise SystemExit("Missing assets after generation: " + ", ".join(str(p) for p in still_missing))


def random_scene_page_id():
    alphabet = string.ascii_uppercase + string.digits
    rng = random.SystemRandom()
    chunks = [8, 4, 4, 4, 4, 12]
    return "-".join("".join(rng.choice(alphabet) for _ in range(n)) for n in chunks) + ".sdProfile"


def build_scene_manifest(name="GIF Deck"):
    page_id = random_scene_page_id()
    actions = {}
    for row in range(3):
        for col in range(5):
            actions[f"{col},{row}"] = {
                "ActionID": str(uuid.uuid4()),
                "Controller": "Keypad",
                "Name": "Full Deck GIF",
                "Settings": {},
                "State": 0,
                "States": [{"Image": "static/tile.png"}],
                "UUID": ACTION_UUID,
            }
    return {
        "Actions": actions,
        "AppIdentifier": "",
        "DeviceModel": "20GBA9901",
        "DeviceSerialNumber": "",
        "DeviceUUID": "CN001V3Device",
        "Name": name,
        "Pages": {"Current": page_id, "Pages": [page_id]},
        "Version": "1.0",
    }


def write_zip_entry(zf, arcname, data=None, is_dir=False):
    info = zipfile.ZipInfo(arcname, date_time=FIXED_ZIP_TIME)
    info.create_system = 0
    if is_dir:
        info.external_attr = (0o40755 << 16) | 0x10
        zf.writestr(info, b"")
    else:
        info.external_attr = 0o644 << 16
        info.compress_type = zipfile.ZIP_DEFLATED
        zf.writestr(info, data)


def make_scene(path, name="GIF Deck"):
    manifest = build_scene_manifest(name)
    data = json.dumps(manifest, indent=1, ensure_ascii=False).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        write_zip_entry(zf, "Images/", is_dir=True)
        write_zip_entry(zf, "profiles/", is_dir=True)
        write_zip_entry(zf, "manifest.json", data)
    return manifest


def make_installer():
    text = INSTALLER_TEMPLATE.read_text(encoding="utf-8")
    text = text.replace("@VERSION@", VERSION).replace("@ZIP_URL@", RELEASE_URL)
    text = text.replace("\r\n", "\n").replace("\n", "\r\n")
    out = RELEASE / INSTALLER_NAME
    out.write_bytes(text.encode("utf-8"))
    return out


def copy_plugin_files():
    if PLUGIN_OUT.exists():
        shutil.rmtree(PLUGIN_OUT)
    (PLUGIN_OUT / "plugin").mkdir(parents=True)
    (PLUGIN_OUT / "propertyInspector").mkdir()
    (PLUGIN_OUT / "extras").mkdir()
    shutil.copyfile(PROFILE_INSTALLER_SOURCE, PLUGIN_OUT / "extras" / PROFILE_INSTALLER_NAME)

    shutil.copyfile(SRC / "manifest.json", PLUGIN_OUT / "manifest.json")
    for name in ("index.html", "pi.css", "pi.js"):
        shutil.copyfile(SRC / "propertyInspector" / name, PLUGIN_OUT / "propertyInspector" / name)

    static_out = PLUGIN_OUT / "static"
    static_out.mkdir()
    for name in ("plugin-icon.png", "category-icon.png", "key-icon.png", "action-icon.png", "tile.png", "demo.gif"):
        shutil.copyfile(ASSETS / name, static_out / name)
    shutil.copytree(ASSETS / "tiles", static_out / "tiles")


def bundle_backend():
    bun = find_bun()
    out_file = PLUGIN_OUT / "plugin" / "index.js"
    run([
        bun, "build", SRC / "plugin" / "index.js",
        "--target=node", "--format=cjs", "--outfile", out_file,
    ])
    if not out_file.exists() or out_file.stat().st_size < 20000:
        raise SystemExit("Bundling did not produce a complete plugin/index.js")
    return out_file


def make_plugin_zip(zip_path, plugin_dir):
    count = 0
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        entries = [plugin_dir] + sorted(plugin_dir.rglob("*"))
        for path in entries:
            rel = path.relative_to(ROOT).as_posix()
            if path.is_dir():
                write_zip_entry(zf, rel + "/", is_dir=True)
            else:
                parts = path.relative_to(plugin_dir).parts
                if "log" in parts or "__pycache__" in parts or path.name == ".DS_Store":
                    continue
                write_zip_entry(zf, rel, path.read_bytes())
                count += 1
    return count


def make_previews():
    tmp = PREVIEW / ".tmp"
    try:
        run(["node", str(TOOLS / "preview.js"), str(tmp)])
        run([sys.executable, str(TOOLS / "make_assets.py"), "compose-preview", str(tmp)])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def read_json_from_zip(zip_path, name):
    with zipfile.ZipFile(zip_path) as zf:
        return json.loads(zf.read(name).decode("utf-8-sig"))


def validate():
    errors = []

    def check(cond, message):
        if not cond:
            errors.append(message)

    manifest = json.loads((PLUGIN_OUT / "manifest.json").read_text(encoding="utf-8"))
    check(manifest.get("SDKVersion") == 3, "manifest SDKVersion must be 3")
    check(manifest.get("UUID") == PLUGIN_ID, "manifest UUID mismatch")
    check(manifest.get("Version") == VERSION, "manifest Version mismatch")
    package_version = json.loads((ROOT / "package.json").read_text(encoding="utf-8")).get("version")
    check(package_version == VERSION, "package.json version differs from manifest Version")
    check(manifest.get("Name") == "GIF Deck", "manifest Name mismatch")
    check(manifest.get("Nodejs", {}).get("Version") == "20", "manifest Nodejs.Version must be 20")
    actions = manifest.get("Actions", [])
    check(len(actions) == 1, "manifest must contain exactly one action")
    action = actions[0] if actions else {}
    check(action.get("UUID") == ACTION_UUID, "action UUID mismatch")
    check(action.get("Controllers") == ["Keypad"], "action must target Keypad only")
    for field in ("Icon",):
        check((PLUGIN_OUT / manifest[field]).exists(), f"missing manifest {field}: {manifest.get(field)}")
    check((PLUGIN_OUT / manifest["CategoryIcon"]).exists(), "missing category icon")
    profiles = manifest.get("Profiles")
    check(isinstance(profiles, list) and len(profiles) == 1, "manifest must declare one bundled profile")
    profile_entry = profiles[0] if isinstance(profiles, list) and profiles else {}
    check(profile_entry.get("Name") == TAKEOVER_PROFILE_NAME, "bundled profile Name mismatch")
    check(profile_entry.get("DeviceType") == 2, "bundled profile DeviceType must be 2")
    check(profile_entry.get("AutoInstall", True) is True, "bundled profile AutoInstall must be true")
    check(profile_entry.get("ReadOnly") is False, "bundled profile ReadOnly must be false")
    bundled_profile = PLUGIN_OUT / TAKEOVER_PROFILE_FILE
    check(bundled_profile.exists(), "bundled profile file is missing from the plugin folder")
    entry_installer = PLUGIN_OUT / "extras" / PROFILE_INSTALLER_NAME
    check(entry_installer.exists(), "bundled profile installer script is missing from the plugin folder")
    if entry_installer.exists():
        entry_text = entry_installer.read_text(encoding="utf-8", errors="replace")
        for needle in ("InstalledByPluginUUID", "PreconfiguredName", PLUGIN_ID, TAKEOVER_PROFILE_NAME,
                       "Pages", "StreamDockConfig.ini", "ConvertTo-Json"):
            check(needle in entry_text, f"profile installer script lacks {needle}")
        check(f"$PluginUuid = '{PLUGIN_ID}'" in entry_text,
              "profile installer plugin UUID does not match the build")
        check(f"$SceneName = '{TAKEOVER_PROFILE_NAME}'" in entry_text,
              "profile installer scene name does not match the build")
        check("Set-JsonProperty $manifest 'DeviceUUID' 'CN001V3Device'" in entry_text,
              "profile installer DeviceUUID does not match the build")
        check("Set-JsonProperty $manifest 'DeviceModel' '20GBA9901'" in entry_text,
              "profile installer DeviceModel does not match the build")
    for stale_copy in (RELEASE / TAKEOVER_PROFILE_FILE, RELEASE / "GIF-Deck-Screensaver.streamDockProfile"):
        check(not stale_copy.exists(), f"release must not contain a standalone screensaver profile: {stale_copy.name}")
    if bundled_profile.exists():
        profile_scene = read_json_from_zip(bundled_profile, "manifest.json")
        check(profile_scene.get("Name") == TAKEOVER_PROFILE_NAME, "bundled profile scene Name mismatch")
        check(profile_scene.get("DeviceUUID") == "CN001V3Device", "bundled profile DeviceUUID mismatch")
        check(profile_scene.get("DeviceModel") == "20GBA9901", "bundled profile DeviceModel mismatch")
        profile_actions = profile_scene.get("Actions", {})
        check(len(profile_actions) == 15, "bundled profile must place exactly 15 keys")
        check(all(entry.get("UUID") == ACTION_UUID for entry in profile_actions.values()),
              "bundled profile keys must all use the GIF Deck action")
    for field in ("CodePathWin", "CodePathMac"):
        check((PLUGIN_OUT / manifest[field]).exists(), f"missing {field}: {manifest.get(field)}")
    check((PLUGIN_OUT / action.get("PropertyInspectorPath", "")).exists(), "missing property inspector")
    check((PLUGIN_OUT / action["Icon"]).exists(), "missing action icon")
    check((PLUGIN_OUT / action["States"][0]["Image"]).exists(), "missing state image")
    check(action["States"][0]["Image"] == "static/key-icon.png", "action default image must be the 144px key icon")
    check((PLUGIN_OUT / "static" / "key-icon.png").exists(), "missing 144px key icon")
    bundle_text = (PLUGIN_OUT / "plugin" / "index.js").read_text(encoding="utf-8", errors="replace")
    for leak in {str(ROOT), str(SRC), ROOT.as_posix(), SRC.as_posix()}:
        check(leak not in bundle_text, f"bundle contains the build machine path: {leak}")
    check((PLUGIN_OUT / "static" / "demo.gif").read_bytes()[:6] in (b"GIF87a", b"GIF89a"), "demo.gif is not a GIF")
    for r in range(3):
        for c in range(5):
            check((PLUGIN_OUT / "static" / "tiles" / f"tile-{c}-{r}.png").exists(), f"missing splash tile {c},{r}")

    scene_path = RELEASE / SCENE_NAME
    check(scene_path.exists(), "scene file was not built")
    if scene_path.exists():
        scene = read_json_from_zip(scene_path, "manifest.json")
        expected_keys = {f"{c},{r}" for r in range(3) for c in range(5)}
        scene_actions = scene.get("Actions", {})
        check(set(scene_actions.keys()) == expected_keys, "scene must place exactly 15 keys and no info slots")
        for key, entry in scene_actions.items():
            check(entry.get("UUID") == ACTION_UUID, f"scene action {key} has wrong UUID")
            check(entry.get("Controller") == "Keypad", f"scene action {key} must be a Keypad action")
            check(entry.get("States", [{}])[0].get("Image") == "static/tile.png", f"scene action {key} image mismatch")
        check(scene.get("DeviceModel") == "20GBA9901", "scene DeviceModel mismatch")
        check(scene.get("DeviceUUID") == "CN001V3Device", "scene DeviceUUID mismatch")
        pages = scene.get("Pages", {})
        check(pages.get("Current") in pages.get("Pages", []), "scene Pages mismatch")

    zip_path = RELEASE / ZIP_NAME
    check(zip_path.exists(), "release ZIP missing")
    check(not (RELEASE / PLUGIN_FOLDER).exists(), "release must not contain the duplicate .sdPlugin ZIP")
    if zip_path.exists():
        with zipfile.ZipFile(zip_path) as zf:
            bad = zf.testzip()
            check(bad is None, f"release ZIP is corrupt at {bad}")
            names = zf.namelist()
            check(all(n == PLUGIN_FOLDER + "/" or n.startswith(PLUGIN_FOLDER + "/") for n in names),
                  "release ZIP contains files outside the plugin folder")
            check(f"{PLUGIN_FOLDER}/manifest.json" in names, "release ZIP lacks manifest.json")
            check(f"{PLUGIN_FOLDER}/plugin/index.js" in names, "release ZIP lacks plugin/index.js")
            check(f"{PLUGIN_FOLDER}/extras/{SCENE_NAME}" in names, "release ZIP lacks the scene file")
            check(f"{PLUGIN_FOLDER}/extras/{PROFILE_INSTALLER_NAME}" in names,
                  "release ZIP lacks the profile installer script")
            check(f"{PLUGIN_FOLDER}/{TAKEOVER_PROFILE_FILE}" in names, "release ZIP lacks the bundled screensaver profile")
            check(not any("/log/" in n for n in names), "release ZIP must not include log files")

    installer_path = RELEASE / INSTALLER_NAME
    check(installer_path.exists(), "release installer missing")
    if installer_path.exists():
        installer = installer_path.read_text(encoding="utf-8")
        check(installer.startswith("@echo off"), "installer must start with @echo off")
        check(f"GD_VERSION={VERSION}" in installer, "installer version mismatch")
        check(f"GD_ZIP_URL={RELEASE_URL}" in installer, "installer download URL mismatch")
        check("@VERSION@" not in installer and "@ZIP_URL@" not in installer,
              "installer has unreplaced placeholders")
        check("GIF Deck Screensaver.streamDockProfile" in installer,
              "installer does not mention the bundled profile")
        check("Install Profiles" in installer, "installer does not explain the Install Profiles prompt")
        check("extras\\" + PROFILE_INSTALLER_NAME in installer,
              "installer does not call the profile installer script")
        check(r'Install-Screensaver-Profile.ps1" -ProfileFile "%GD_PLUGIN%\GIF Deck Screensaver.streamDockProfile"' in installer,
              "installer does not pass the bundled profile to the profile installer")
        check("GD_SCENE_OK" in installer, "installer does not report the profile install result")
        check("previous scene and page" in installer, "installer does not explain the return to the previous scene and page")
        check('findstr /I /C:"Stream Controller.exe"' in installer,
              "installer running-app check missing")
        check("Stream Controller is running." in installer,
              "installer does not wait for Stream Controller to close")
        check(f"The local GIF-Deck-Plugin.zip is not GIF Deck {VERSION}." in installer,
              "installer does not fall back to the pinned download for an old local ZIP")
    root_installer = (ROOT / "install.bat").read_text(encoding="utf-8", errors="replace")
    check(f"GD_VERSION={VERSION}" in root_installer, "install.bat version mismatch")
    check('findstr /I /C:"Stream Controller.exe"' in root_installer,
          "install.bat running-app check missing")
    check("Install Profiles" in root_installer, "install.bat does not explain the Install Profiles prompt")
    check("extras\\" + PROFILE_INSTALLER_NAME in root_installer, "install.bat does not call the profile installer script")
    check(r'Install-Screensaver-Profile.ps1" -ProfileFile "%GD_PLUGIN%\GIF Deck Screensaver.streamDockProfile"' in root_installer,
          "install.bat does not pass the bundled profile to the profile installer")
    check("GD_SCENE_OK" in root_installer, "install.bat does not report the profile install result")
    mac_installer = (ROOT / "install-mac.command").read_text(encoding="utf-8", errors="replace")
    check("Install Profiles" in mac_installer, "install-mac.command does not explain the Install Profiles prompt")
    check("previous scene and page" in mac_installer, "install-mac.command does not explain the return to the previous scene and page")

    check((PREVIEW / "device-preview.png").exists(), "preview/device-preview.png missing")

    if errors:
        print("Validation failed:")
        for e in errors:
            print("  - " + e)
        raise SystemExit(1)
    print("Validation passed.")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--refresh-assets", action="store_true")
    parser.add_argument("--skip-preview", action="store_true")
    args = parser.parse_args()

    PREVIEW.mkdir(exist_ok=True)
    RELEASE.mkdir(exist_ok=True)

    ensure_assets(refresh=args.refresh_assets)
    copy_plugin_files()
    bundle_backend()

    scene_zip = RELEASE / SCENE_NAME
    make_scene(scene_zip, "GIF Deck")
    shutil.copyfile(scene_zip, PLUGIN_OUT / "extras" / SCENE_NAME)

    for stale in (RELEASE / TAKEOVER_PROFILE_FILE, RELEASE / "GIF-Deck-Screensaver.streamDockProfile", RELEASE / PLUGIN_FOLDER):
        if stale.is_dir():
            shutil.rmtree(stale)
        elif stale.exists():
            stale.unlink()
    takeover_zip = PLUGIN_OUT / TAKEOVER_PROFILE_FILE
    make_scene(takeover_zip, TAKEOVER_PROFILE_NAME)

    zip_path = RELEASE / ZIP_NAME
    file_count = make_plugin_zip(zip_path, PLUGIN_OUT)
    installer_path = make_installer()
    print(f"Packaged {file_count} files into release/{ZIP_NAME} and wrote release/{INSTALLER_NAME}")

    if not args.skip_preview:
        make_previews()
    else:
        print("Skipped preview generation.")

    validate()
    print("")
    print("Build complete:")
    for p in (installer_path, zip_path, scene_zip, takeover_zip):
        print(f"  {p.relative_to(ROOT)}  ({p.stat().st_size / 1024:.1f} KB)")
    for name in ("device-preview.png", "panel-demo.png"):
        p = PREVIEW / name
        if p.exists():
            print(f"  {p.relative_to(ROOT)}  ({p.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
