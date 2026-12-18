@echo off
rem EnergidashGPT: prompt changes into this Chrome extension with Claude Code.
rem Open it with the EnergidashGPT shortcut in this folder (it appears after the first run), or double-click this file.
setlocal
cd /d "%~dp0"
if /i "%~1"=="run" goto :run

rem ---- Launcher: this window (minimized when started from the shortcut) only opens the EnergidashGPT window.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\setup-launcher.ps1" -Root "%~dp0." -Bat "%~f0" >nul 2>nul

where wt >nul 2>nul
if errorlevel 1 goto :plain_window
if exist "%LOCALAPPDATA%\Microsoft\Windows Terminal\Fragments\EnergidashGPT\energidashgpt.json" (
  start "" wt -p "EnergidashGPT"
) else (
  start "" wt --title "EnergidashGPT" -d "%~dp0." cmd /c "%~f0" run
)
goto :eof

:plain_window
start "EnergidashGPT" cmd /c ""%~f0" run"
goto :eof

rem ---- The EnergidashGPT window itself
:run
chcp 65001 >nul
title EnergidashGPT

where node >nul 2>nul
if errorlevel 1 goto :no_node
where git >nul 2>nul
if errorlevel 1 goto :no_git

if exist "node_modules\" goto :deps_ok
echo Installing project packages (npm install)...
call npm install
if errorlevel 1 goto :failed
:deps_ok

where claude >nul 2>nul
if not errorlevel 1 goto :claude_ok
echo Claude Code is not installed. Installing it now...
powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://claude.ai/install.ps1 | iex"
set "PATH=%USERPROFILE%\.local\bin;%PATH%"
where claude >nul 2>nul
if errorlevel 1 goto :no_claude
:claude_ok

node --no-deprecation --no-warnings "%~dp0tools\prompt-cli.mjs"
if errorlevel 1 goto :failed
goto :eof

:no_node
echo Node.js is not installed. Install it from https://nodejs.org and run this again.
goto :failed
:no_git
echo Git is not installed. Install it from https://git-scm.com and run this again.
goto :failed
:no_claude
echo Claude Code was installed but can't be found yet. Close this window and run EnergidashGPT again.
goto :failed
:failed
echo.
pause
exit /b 1
