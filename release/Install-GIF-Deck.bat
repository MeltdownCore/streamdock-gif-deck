@echo off
setlocal EnableExtensions
title GIF Deck 1.4.0 - Installer

set "GD_VERSION=1.4.0"
set "GD_ZIP_URL=https://github.com/MeltdownCore/streamdock-gif-deck/releases/download/v1.4.0/GIF-Deck-Plugin.zip"
set "GD_LOCAL=%~dp0GIF-Deck-Plugin.zip"
set "GD_DOWNLOAD=%TEMP%\GIF-Deck-Plugin-%GD_VERSION%.zip"
set "GD_STAGE=%TEMP%\GIF-Deck-Install-%GD_VERSION%"
set "GD_DEST=%APPDATA%\HotSpot\StreamDock\plugins"
set "GD_PLUGIN=%GD_DEST%\com.freebuff.streamdock.gifdeck.sdPlugin"
set "GD_DOWNLOADED=0"

echo ============================================================
echo  GIF Deck 1.4.0 - plugin installer for Stream Controller
echo ============================================================
echo.
echo This updates the GIF Deck PLUGIN. It is not a scene file.
echo.

:check_running
tasklist /FI "IMAGENAME eq Stream Controller.exe" 2>nul | findstr /I /C:"Stream Controller.exe" >nul
if errorlevel 1 goto app_closed
echo Stream Controller is running.
echo Quit Stream Controller completely, including the tray icon.
echo Then press any key here to check again, or close this window to cancel.
echo.
pause >nul
goto check_running

:app_closed
echo Stream Controller is closed.
echo.

if exist "%GD_LOCAL%" goto check_local
goto download

:check_local
set "GD_ZIP=%GD_LOCAL%"
echo Checking the local GIF-Deck-Plugin.zip ...
call :extract_check
if "%GD_RC%"=="0" goto use_local
echo.
echo The local GIF-Deck-Plugin.zip is not GIF Deck 1.4.0.
echo It will be ignored; downloading GIF Deck 1.4.0 instead.
echo.
goto download

:use_local
echo Using the local package:
echo   "%GD_ZIP%"
echo.
goto install

:download
if exist "%GD_DOWNLOAD%" del /f /q "%GD_DOWNLOAD%" >nul 2>&1
echo Downloading GIF Deck 1.4.0 ...
where curl.exe >nul 2>&1
if errorlevel 1 goto download_ps
curl.exe -fL --retry 2 --connect-timeout 20 -o "%GD_DOWNLOAD%" "%GD_ZIP_URL%"
if not errorlevel 1 goto downloaded
:download_ps
if exist "%GD_DOWNLOAD%" del /f /q "%GD_DOWNLOAD%" >nul 2>&1
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri $env:GD_ZIP_URL -OutFile $env:GD_DOWNLOAD; exit 0 } catch { Write-Host $_.Exception.Message; exit 1 }"
if errorlevel 1 goto download_failed
goto downloaded

:downloaded
set "GD_ZIP=%GD_DOWNLOAD%"
set "GD_DOWNLOADED=1"
echo Download complete. Checking the package ...
call :extract_check
if "%GD_RC%"=="0" goto install
if "%GD_RC%"=="2" goto version_mismatch
goto extract_failed

:install
if exist "%GD_DEST%" goto dest_ready
mkdir "%GD_DEST%" >nul 2>&1
if not exist "%GD_DEST%" goto dest_failed
:dest_ready
if exist "%GD_PLUGIN%" rmdir /s /q "%GD_PLUGIN%"
if exist "%GD_PLUGIN%" goto locked
echo Installing GIF Deck 1.4.0 to:
echo   "%GD_PLUGIN%"
echo.
xcopy "%GD_STAGE%\com.freebuff.streamdock.gifdeck.sdPlugin" "%GD_PLUGIN%\" /E /I /Y /Q >nul
if errorlevel 1 goto copy_failed
if not exist "%GD_PLUGIN%\manifest.json" goto copy_failed
if not exist "%GD_PLUGIN%\GIF Deck Screensaver.streamDockProfile" goto copy_failed
if not exist "%GD_PLUGIN%\extras\Install-Screensaver-Profile.ps1" goto copy_failed

if "%GD_DOWNLOADED%"=="1" del /f /q "%GD_DOWNLOAD%" >nul 2>&1
rmdir /s /q "%GD_STAGE%" >nul 2>&1

echo.
echo Installing the 15-key screensaver scene in Stream Controller ...
set "GD_SCENE_OK=0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%GD_PLUGIN%\extras\Install-Screensaver-Profile.ps1" -ProfileFile "%GD_PLUGIN%\GIF Deck Screensaver.streamDockProfile"
if not errorlevel 1 set "GD_SCENE_OK=1"
echo.
echo GIF Deck 1.4.0 is installed.
echo Your saved GIF, settings and screensaver playlist are kept.
echo.
echo NEXT STEPS
echo   1. Start Stream Controller again.
echo   2. Add ONE "Full Deck GIF" key if you do not have one yet.
echo   3. Set the idle time on the Screensaver tab. When the deck is idle
echo      for that time, it switches to the "GIF Deck Screensaver" scene
echo      and plays your playlist on all 15 keys.
echo   4. Double-click any deck key to stop the screensaver. Stream
echo      Controller returns to your previous scene and page.
echo.
if "%GD_SCENE_OK%"=="1" goto scene_ok_note
echo [WARN] Could not install the "GIF Deck Screensaver" scene.
echo The plugin is installed, but the automatic scene switch needs this
echo scene. Quit Stream Controller, run this installer again, and start
echo Stream Controller.
goto scene_note_done
:scene_ok_note
echo The "GIF Deck Screensaver" scene is installed in Stream Controller.
:scene_note_done
echo If Stream Controller still asks to install bundled profiles, click
echo "Install Profiles". If you imported an old "GIF Deck Screensaver"
echo scene from a .streamDockProfile file, delete that normal scene.
echo.
pause
exit /b 0

:extract_check
set "GD_RC=1"
if exist "%GD_STAGE%" rmdir /s /q "%GD_STAGE%" >nul 2>&1
mkdir "%GD_STAGE%" >nul 2>&1
if not exist "%GD_STAGE%" exit /b 0
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "try { Expand-Archive -LiteralPath $env:GD_ZIP -DestinationPath $env:GD_STAGE -Force; $p = Join-Path $env:GD_STAGE 'com.freebuff.streamdock.gifdeck.sdPlugin\manifest.json'; if (-not (Test-Path -LiteralPath $p)) { Write-Host 'manifest.json is missing'; exit 1 }; $m = Get-Content -Raw -LiteralPath $p | ConvertFrom-Json; if ($m.Version -ne $env:GD_VERSION) { Write-Host ('The package contains version ' + $m.Version); exit 2 }; exit 0 } catch { Write-Host $_.Exception.Message; exit 1 }"
if errorlevel 2 goto extract_check_wrong
if errorlevel 1 exit /b 0
if not exist "%GD_STAGE%\com.freebuff.streamdock.gifdeck.sdPlugin\GIF Deck Screensaver.streamDockProfile" exit /b 0
set "GD_RC=0"
exit /b 0
:extract_check_wrong
set "GD_RC=2"
exit /b 0

:download_failed
echo [ERROR] Could not download the plugin package.
echo Download this file by hand and put it next to this installer:
echo   "%GD_ZIP_URL%"
echo.
pause
exit /b 1

:version_mismatch
echo [ERROR] The downloaded package is not GIF Deck 1.4.0.
echo Run this installer again later.
echo.
pause
exit /b 1

:extract_failed
echo [ERROR] The plugin package could not be extracted.
echo The download may be incomplete. Run this installer again.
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
echo Quit Stream Controller completely, then run this installer again.
echo.
pause
exit /b 1

:copy_failed
echo [ERROR] Could not copy the new plugin files.
echo Quit Stream Controller completely, then run this installer again.
echo.
pause
exit /b 1
