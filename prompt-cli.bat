@echo off
rem Extension Prompt CLI: prompt changes into this Chrome extension with Claude Code.
rem Double-click this file, or run it from a terminal in this folder.
setlocal
cd /d "%~dp0"
title Extension Prompt CLI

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

node "%~dp0tools\prompt-cli.mjs"
if errorlevel 1 goto :failed
goto :eof

:no_node
echo Node.js is not installed. Install it from https://nodejs.org and run this again.
goto :failed
:no_git
echo Git is not installed. Install it from https://git-scm.com and run this again.
goto :failed
:no_claude
echo Claude Code was installed but can't be found yet. Close this window and run prompt-cli.bat again.
goto :failed
:failed
echo.
pause
exit /b 1
