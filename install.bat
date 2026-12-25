@echo off
setlocal
title GIF Deck - Installer

set "GD_ZIP=%~dp0release\GIF-Deck-Plugin.zip"
set "GD_DEST=%APPDATA%\HotSpot\StreamDock\plugins"
set "GD_PLUGIN=%GD_DEST%\com.freebuff.streamdock.gifdeck.sdPlugin"
set "GD_SCENE=%GD_PLUGIN%\extras\GIF Deck.streamDockProfile"

echo ============================================================
echo  GIF Deck - full-deck GIF plugin for Stream Controller
echo ============================================================
echo.

if not exist "%GD_ZIP%" (
  echo [ERROR] Plugin archive was not found:
  echo   %GD_ZIP%
  echo Keep install.bat in the project folder next to the release folder.
  echo.
  pause
  exit /b 1
)

if not exist "%GD_DEST%" mkdir "%GD_DEST%"

if exist "%GD_PLUGIN%" (
  echo Removing the previous installation...
  rmdir /s /q "%GD_PLUGIN%"
  if exist "%GD_PLUGIN%" (
    echo [ERROR] Could not replace the old plugin folder.
    echo Quit Stream Controller completely, then run install.bat again.
    echo.
    pause
    exit /b 1
  )
)

echo Installing to:
echo   %GD_PLUGIN%
echo.

powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath $env:GD_ZIP -DestinationPath $env:GD_DEST -Force"
if errorlevel 1 (
  echo [ERROR] The archive could not be extracted.
  echo.
  pause
  exit /b 1
)

if not exist "%GD_PLUGIN%\manifest.json" (
  echo [ERROR] Install failed: manifest.json was not found after extraction.
  echo.
  pause
  exit /b 1
)

echo.
echo Installed successfully.
echo.
echo Next steps:
echo   1. Quit Stream Controller completely, including the tray icon, then reopen it.
echo   2. Open Settings - Scenes - Import Scene and choose:
echo        %GD_SCENE%
echo      A new scene "GIF Deck" will fill all 15 keys. Existing scenes are not changed.
echo   3. Switch to the new scene and open any GIF Deck key to choose your GIF.
echo.
pause
exit /b 0
