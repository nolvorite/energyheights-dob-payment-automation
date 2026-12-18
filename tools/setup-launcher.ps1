# Called by the launcher .bat (PROMPTER.bat) on every start. Keeps two things up to date for this folder:
#  1. EnergidashGPT.lnk in the project folder: the favicon as its icon; its own window starts minimized.
#  2. A Windows Terminal profile "EnergidashGPT" with the same icon, so the tab shows it.
param([Parameter(Mandatory = $true)][string]$Root, [Parameter(Mandatory = $true)][string]$Bat)

$ErrorActionPreference = 'Stop'
$Root = (Resolve-Path -LiteralPath $Root).Path
$bat = (Resolve-Path -LiteralPath $Bat).Path
$ico = Join-Path $Root 'tools\energidashgpt.ico'

# 1. Shortcut
try {
  $shell = New-Object -ComObject WScript.Shell
  $lnk = $shell.CreateShortcut((Join-Path $Root 'EnergidashGPT.lnk'))
  $lnk.TargetPath = $env:ComSpec
  $lnk.Arguments = '/c "' + $bat + '"'
  $lnk.WorkingDirectory = $Root
  $lnk.WindowStyle = 7 # minimized
  $lnk.IconLocation = "$ico,0"
  $lnk.Description = 'EnergidashGPT: change the Chrome extension by describing what you want'
  $lnk.Save()
} catch {
  Write-Host "Could not create the EnergidashGPT shortcut: $_"
}

# 2. Windows Terminal profile (a "fragment": Windows Terminal reads it without touching its own settings)
try {
  $dir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows Terminal\Fragments\EnergidashGPT'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $entry = [ordered]@{
    name                     = 'EnergidashGPT'
    commandline              = 'cmd.exe /c "' + $bat + '" run'
    startingDirectory        = $Root
    icon                     = $ico
    tabTitle                 = 'EnergidashGPT'
    suppressApplicationTitle = $true
  }
  $json = ConvertTo-Json -InputObject @{ profiles = @($entry) } -Depth 4
  [System.IO.File]::WriteAllText((Join-Path $dir 'energidashgpt.json'), $json) # UTF-8 without BOM
} catch {
  Write-Host "Could not create the Windows Terminal profile: $_"
}
