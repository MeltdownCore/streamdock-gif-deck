param(
  [Parameter(Mandatory = $true)][string]$ProfileFile,
  [string]$ProfilesDir = ''
)

# Installs the bundled 15-key "GIF Deck Screensaver" scene into Stream Controller.
# Run this while Stream Controller is closed. It writes the same scene folder
# and manifest fields that Stream Controller uses when it imports a bundled
# plugin profile (InstalledByPluginUUID and PreconfiguredName). No user scene is
# changed or removed. Running it again updates the same scene in place.

$ErrorActionPreference = 'Stop'
$PluginUuid = 'com.freebuff.streamdock.gifdeck'
$SceneName = 'GIF Deck Screensaver'
$ProfileFolderSuffix = '.sdProfile'

function Set-JsonProperty {
  param($Object, [string]$Name, $Value)
  if ($Object.PSObject.Properties.Name -contains $Name) {
    $Object.$Name = $Value
  } else {
    $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value
  }
}

function New-ProfileId {
  $chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  $sizes = @(8, 4, 4, 4, 4, 12)
  $groups = @()
  foreach ($n in $sizes) {
    $sb = New-Object System.Text.StringBuilder
    for ($i = 0; $i -lt $n; $i++) {
      [void]$sb.Append($chars[(Get-Random -Minimum 0 -Maximum $chars.Length)])
    }
    $groups += $sb.ToString()
  }
  return ($groups -join '-')
}

try {
  if (-not (Test-Path -LiteralPath $ProfileFile -PathType Leaf)) {
    throw "The bundled screensaver scene file was not found: $ProfileFile"
  }
  if ([string]::IsNullOrWhiteSpace($ProfilesDir)) {
    if ([string]::IsNullOrWhiteSpace($env:APPDATA)) { throw 'The APPDATA folder is not set.' }
    $ProfilesDir = Join-Path $env:APPDATA 'HotSpot\StreamDock\profiles'
  }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead($ProfileFile)
  try {
    $entry = $null
    foreach ($e in $zip.Entries) {
      if ($e.FullName -ieq 'manifest.json') { $entry = $e; break }
    }
    if ($null -eq $entry) { throw 'The bundled screensaver scene has no manifest.json.' }
    $reader = New-Object System.IO.StreamReader($entry.Open(), [System.Text.Encoding]::UTF8)
    try { $manifestText = $reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally {
    $zip.Dispose()
  }
  $manifest = $manifestText | ConvertFrom-Json
  if ($null -eq $manifest -or $null -eq $manifest.Actions) {
    throw 'The bundled screensaver scene is not valid.'
  }

  $streamDockDir = Split-Path -Parent $ProfilesDir
  $iniPath = Join-Path $streamDockDir 'config\StreamDockConfig.ini'
  $serial = ''
  if (Test-Path -LiteralPath $iniPath -PathType Leaf) {
    $iniText = [System.IO.File]::ReadAllText($iniPath)
    $match = [regex]::Match($iniText, '(?m)^CN001V3Device\\SerialNumber=(.+?)\r?$')
    if ($match.Success) { $serial = $match.Groups[1].Value.Trim() }
  }

  $existing = $null
  if (Test-Path -LiteralPath $ProfilesDir -PathType Container) {
    foreach ($dir in @(Get-ChildItem -LiteralPath $ProfilesDir -Directory -Filter '*.sdProfile')) {
      $otherManifest = Join-Path $dir.FullName 'manifest.json'
      if (-not (Test-Path -LiteralPath $otherManifest -PathType Leaf)) { continue }
      try { $other = [System.IO.File]::ReadAllText($otherManifest) | ConvertFrom-Json } catch { continue }
      if ($other.InstalledByPluginUUID -ieq $PluginUuid -and $other.PreconfiguredName -ieq $SceneName) {
        $existing = $dir
        break
      }
    }
  }

  if ($null -ne $existing) {
    $targetDir = $existing.FullName
    $folderName = $existing.Name
    $state = 'updated'
  } else {
    $folderName = [string]$manifest.Pages.Current
    if ($folderName -notmatch '^[A-Za-z0-9-]+\.sdProfile$') {
      $folderName = (New-ProfileId) + $ProfileFolderSuffix
    }
    $tries = 0
    while (Test-Path -LiteralPath (Join-Path $ProfilesDir $folderName)) {
      $folderName = (New-ProfileId) + $ProfileFolderSuffix
      $tries++
      if ($tries -gt 20) { throw 'Could not choose a free scene folder name.' }
    }
    $targetDir = Join-Path $ProfilesDir $folderName
    $state = 'installed'
  }

  $pages = [pscustomobject]@{ Current = $folderName; Pages = @($folderName) }
  Set-JsonProperty $manifest 'Name' $SceneName
  Set-JsonProperty $manifest 'Pages' $pages
  Set-JsonProperty $manifest 'ReadOnly' $false
  Set-JsonProperty $manifest 'SceneVersion' 1
  Set-JsonProperty $manifest 'InstalledByPluginUUID' $PluginUuid
  Set-JsonProperty $manifest 'PreconfiguredName' $SceneName
  Set-JsonProperty $manifest 'DeviceUUID' 'CN001V3Device'
  Set-JsonProperty $manifest 'DeviceModel' '20GBA9901'
  if ([string]::IsNullOrWhiteSpace([string]$manifest.AppIdentifier)) {
    Set-JsonProperty $manifest 'AppIdentifier' ''
  }
  if ($serial -ne '') {
    Set-JsonProperty $manifest 'DeviceSerialNumber' $serial
  } elseif ($null -eq $manifest.DeviceSerialNumber) {
    Set-JsonProperty $manifest 'DeviceSerialNumber' ''
  }

  New-Item -ItemType Directory -Force -Path $targetDir | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $targetDir 'Images') | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $targetDir 'profiles') | Out-Null
  $json = $manifest | ConvertTo-Json -Depth 12
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  $targetManifest = Join-Path $targetDir 'manifest.json'
  [System.IO.File]::WriteAllText($targetManifest, $json, $utf8)

  $check = [System.IO.File]::ReadAllText($targetManifest) | ConvertFrom-Json
  if ($check.InstalledByPluginUUID -ne $PluginUuid -or $check.PreconfiguredName -ne $SceneName) {
    throw 'The scene file was written but could not be verified.'
  }
  if ($check.Pages.Current -ne $folderName -or @($check.Pages.Pages).Count -ne 1 -or @($check.Pages.Pages)[0] -ne $folderName) {
    throw 'The scene pages were written but could not be verified.'
  }
  $keyCount = @($check.Actions.PSObject.Properties).Count
  if ($keyCount -ne 15) {
    throw "The screensaver scene has $keyCount keys instead of 15."
  }
  if ($state -eq 'updated') {
    Write-Host "Screensaver scene is already installed: `"$SceneName`""
  } else {
    Write-Host "Installed screensaver scene: `"$SceneName`""
  }
  Write-Host "  $targetDir"
  exit 0
} catch {
  Write-Host ('[ERROR] ' + $_.Exception.Message)
  exit 1
}
