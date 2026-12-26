@echo off
setlocal EnableExtensions
title GIF Deck - Installer

set "GD_VERSION=1.2.2"
set "GD_ZIP=%~dp0release\GIF-Deck-Plugin.zip"
set "GD_STAGE=%TEMP%\GIF-Deck-Install-%GD_VERSION%"
set "GD_DEST=%APPDATA%\HotSpot\StreamDock\plugins"
set "GD_PLUGIN=%GD_DEST%\com.freebuff.streamdock.gifdeck.sdPlugin"

echo ============================================================
echo  GIF Deck - full-deck GIF plugin for Stream Controller
echo ============================================================
echo.

if exist "%GD_ZIP%" goto zip_ready
echo [ERROR] Plugin archive was not found:
echo   "%GD_ZIP%"
echo Keep install.bat in the project folder next to the release folder.
echo.
pause
exit /b 1

:zip_ready
tasklist /FI "IMAGENAME eq Stream Controller.exe" 2>nul | findstr /I /C:"Stream Controller.exe" >nul
if errorlevel 1 goto app_closed
echo Stream Controller is running.
echo Quit Stream Controller completely, including the tray icon.
echo Then press any key here to check again, or close this window to cancel.
echo.
pause >nul
goto zip_ready

:app_closed
echo Stream Controller is closed.
echo.
if exist "%GD_STAGE%" rmdir /s /q "%GD_STAGE%" >nul 2>&1
mkdir "%GD_STAGE%" >nul 2>&1
if not exist "%GD_STAGE%" goto stage_failed
echo Extracting GIF Deck %GD_VERSION% ...
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "try { Expand-Archive -LiteralPath $env:GD_ZIP -DestinationPath $env:GD_STAGE -Force; $p = Join-Path $env:GD_STAGE 'com.freebuff.streamdock.gifdeck.sdPlugin\manifest.json'; if (-not (Test-Path -LiteralPath $p)) { Write-Host 'manifest.json is missing'; exit 1 }; $m = Get-Content -Raw -LiteralPath $p | ConvertFrom-Json; if ($m.Version -ne $env:GD_VERSION) { Write-Host ('The package contains version ' + $m.Version); exit 2 }; exit 0 } catch { Write-Host $_.Exception.Message; exit 1 }"
if errorlevel 2 goto version_mismatch
if errorlevel 1 goto extract_failed
set "GD_NEW=%GD_STAGE%\com.freebuff.streamdock.gifdeck.sdPlugin"
if not exist "%GD_NEW%\GIF Deck Screensaver.streamDockProfile" goto extract_failed

if exist "%GD_DEST%" goto dest_ready
mkdir "%GD_DEST%" >nul 2>&1
if not exist "%GD_DEST%" goto dest_failed
:dest_ready
if exist "%GD_PLUGIN%" rmdir /s /q "%GD_PLUGIN%"
if exist "%GD_PLUGIN%" goto locked
echo Installing to:
echo   "%GD_PLUGIN%"
echo.
xcopy "%GD_NEW%" "%GD_PLUGIN%\" /E /I /Y /Q >nul
if errorlevel 1 goto copy_failed
if not exist "%GD_PLUGIN%\manifest.json" goto copy_failed
if not exist "%GD_PLUGIN%\GIF Deck Screensaver.streamDockProfile" goto copy_failed
rmdir /s /q "%GD_STAGE%" >nul 2>&1

echo.
echo GIF Deck %GD_VERSION% is installed.
echo Your saved GIF, settings and screensaver playlist are kept.
echo.
echo NEXT STEPS
echo   1. Start Stream Controller again.
echo   2. When Stream Controller asks:
echo        "Plugin GIF Deck contains one or more preconfigured profiles..."
echo      click "Install Profiles".
echo      This installs the 15-key "GIF Deck Screensaver" profile used by
echo      the one-key screen saver.
echo   3. If you imported "GIF Deck Screensaver" from a .streamDockProfile
echo      file earlier, delete that normal scene. It is not the bundled
echo      plugin profile and the screen saver does not use it.
echo   4. Add ONE "Full Deck GIF" key. While the screen saver runs it
echo      covers all 15 keys. Double-click any deck key to stop it; it
echo      returns after the idle time set in the panel.
echo.
echo Optional: to fill all 15 keys for the main GIF, import this scene
echo from Settings - Scenes:
echo   "%GD_PLUGIN%\extras\GIF Deck.streamDockProfile"
echo.
pause
exit /b 0

:stage_failed
echo [ERROR] Could not create a temporary folder for the package.
echo.
pause
exit /b 1

:version_mismatch
echo [ERROR] The package in release\GIF-Deck-Plugin.zip is a different version.
echo Rebuild the plugin with: python tools\build.py
echo.
pause
exit /b 1

:extract_failed
echo [ERROR] The plugin package could not be extracted.
echo.
pause
exit /b 1

:dest_failed
echo [ERROR] Could not create the plugins folder:
echo   "%GD_DEST%"
echo.
pause
exit /b 1

:locked
echo [ERROR] Could not remove the old plugin folder.
echo Quit Stream Controller completely, then run install.bat again.
echo.
pause
exit /b 1

:copy_failed
echo [ERROR] Could not copy the new plugin files.
echo Quit Stream Controller completely, then run install.bat again.
echo.
pause
exit /b 1
